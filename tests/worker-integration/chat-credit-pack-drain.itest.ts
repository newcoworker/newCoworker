import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { seedBusiness, serviceDb } from "./harness";

/**
 * AI chat credit packs: deduct spent overflow FIFO, never expire unused
 * balance.
 *
 * The live bug: BA Fitness bought $15.00 of packs in Sep 18 to Oct 18 2026
 * and spent $22.18, but credit_micros never drained on spend, so the Oct 18
 * rollover handed back all $15.00 a second time. These assertions hit the
 * real RPCs against real Postgres: the drain, the bonus pile, the effective
 * cap, and the fuse can only be proven there, a mocked query builder cannot
 * prove a FIFO update or a column write.
 *
 * Invariant under test: effective cap for a period P is
 *   base_cap + bonus_spend_micros(P) + sum(unvoided credit_micros),
 * so draining a grant moves micros from the unspent pile into the period
 * bonus WITHOUT shrinking the period's cap.
 */

const PERIOD = "2026-10-01T00:00:00.000Z";
const NEXT_PERIOD = "2026-11-01T00:00:00.000Z";
const STANDARD_BASE = 10_000_000;
const STARTER_BASE = 5_000_000;

type SpendRow = { spend_micros: number | string; fuse_newly_tripped: boolean };
type GrantRow = {
  id: string;
  credit_micros: number | string;
  credit_micros_purchased: number | string;
  clawback_micros_watermark: number | string;
  expires_at: string | null;
  voided_at: string | null;
  purchased_at: string;
};
type SpendState = {
  spend_micros: number | string;
  bonus_spend_micros: number | string;
  fuse_tripped_at: string | null;
};

function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

function firstRow(data: unknown): SpendRow {
  const row = (Array.isArray(data) ? data[0] : data) as SpendRow | null;
  if (!row) throw new Error("spend RPC returned no row");
  return row;
}

async function seedActiveSubscription(db: SupabaseClient, businessId: string): Promise<string> {
  const periodStart = daysFromNow(-10);
  const { error } = await db.from("subscriptions").insert({
    id: randomUUID(),
    business_id: businessId,
    tier: "standard",
    status: "active",
    stripe_subscription_id: `sub_${randomUUID()}`,
    stripe_current_period_start: periodStart
  });
  if (error) throw new Error(`seedActiveSubscription: ${error.message}`);
  return periodStart;
}

async function record(
  db: SupabaseClient,
  businessId: string,
  costMicros: number,
  capMicros: number,
  period = PERIOD,
  baseCapMicros?: number
): Promise<SpendRow> {
  const args: Record<string, unknown> = {
    p_business_id: businessId,
    p_period_start: period,
    p_cost_micros: costMicros,
    p_cap_micros: capMicros
  };
  if (baseCapMicros !== undefined) args.p_base_cap_micros = baseCapMicros;
  const { data, error } = await db.rpc("owner_chat_record_spend", args);
  if (error) throw new Error(`owner_chat_record_spend: ${error.message}`);
  return firstRow(data);
}

async function settle(
  db: SupabaseClient,
  businessId: string,
  actualMicros: number,
  capMicros: number,
  period = PERIOD,
  baseCapMicros: number = STANDARD_BASE
): Promise<SpendRow> {
  const { data, error } = await db.rpc("owner_chat_ai_settle", {
    p_business_id: businessId,
    p_period_start: period,
    p_call_control_id: `cc_${randomUUID()}`,
    p_actual_micros: actualMicros,
    p_cap_micros: capMicros,
    p_base_cap_micros: baseCapMicros
  });
  if (error) throw new Error(`owner_chat_ai_settle: ${error.message}`);
  return firstRow(data);
}

async function grantChat(
  db: SupabaseClient,
  businessId: string,
  micros: number,
  sessionId = `cs_${randomUUID()}`,
  expiresAt: string | null = null
): Promise<{ ok: boolean; duplicate?: boolean; grant_id?: string }> {
  const { data, error } = await db.rpc("apply_chat_credit_grant_from_checkout", {
    p_business_id: businessId,
    p_checkout_session_id: sessionId,
    p_credit_micros: micros,
    p_expires_at: expiresAt
  });
  if (error) throw new Error(`apply_chat_credit_grant_from_checkout: ${error.message}`);
  return data as { ok: boolean; duplicate?: boolean; grant_id?: string };
}

async function spendState(
  db: SupabaseClient,
  businessId: string,
  period = PERIOD
): Promise<SpendState | null> {
  const { data, error } = await db
    .from("owner_chat_model_spend")
    .select("spend_micros, bonus_spend_micros, fuse_tripped_at")
    .eq("business_id", businessId)
    .eq("period_start", period)
    .maybeSingle();
  if (error) throw new Error(`spendState: ${error.message}`);
  return data as SpendState | null;
}

async function grants(db: SupabaseClient, businessId: string): Promise<GrantRow[]> {
  const { data, error } = await db
    .from("chat_spend_credit_grants")
    .select(
      "id, credit_micros, credit_micros_purchased, clawback_micros_watermark, expires_at, voided_at, purchased_at"
    )
    .eq("business_id", businessId)
    .order("purchased_at", { ascending: true })
    .order("id", { ascending: true });
  if (error) throw new Error(`grants: ${error.message}`);
  return (data ?? []) as GrantRow[];
}

async function updateGrant(
  db: SupabaseClient,
  grantId: string,
  patch: Record<string, string | null>
): Promise<void> {
  const { error } = await db
    .from("chat_spend_credit_grants")
    .update(patch)
    .eq("id", grantId);
  if (error) throw new Error(`updateGrant: ${error.message}`);
}

/**
 * Seed a spend row directly, bypassing owner_chat_record_spend, so the row
 * carries pre-drain state exactly like production rows that predate the
 * drain migration (no bonus recorded, grants undrained).
 */
async function seedSpendRow(
  db: SupabaseClient,
  businessId: string,
  period: string,
  spendMicros: number
): Promise<void> {
  const { error } = await db.from("owner_chat_model_spend").insert({
    business_id: businessId,
    period_start: period,
    spend_micros: spendMicros,
    turn_count: 1
  });
  if (error) throw new Error(`seedSpendRow: ${error.message}`);
}

type DrainLedgerRow = {
  grant_id: string;
  business_id: string;
  period_start: string;
  drained_micros: number | string;
};

async function drainLedger(db: SupabaseClient, businessId: string): Promise<DrainLedgerRow[]> {
  const { data, error } = await db
    .from("chat_credit_grant_drain_ledger")
    .select("grant_id, business_id, period_start, drained_micros")
    .eq("business_id", businessId)
    .order("period_start", { ascending: true });
  if (error) throw new Error(`drainLedger: ${error.message}`);
  return (data ?? []) as DrainLedgerRow[];
}

type BackfillLedgerRow = {
  run_id: string;
  kind: string;
  grant_id: string | null;
  period_start: string | null;
  credit_before_micros: number | string | null;
  credit_after_micros: number | string | null;
  bonus_before_micros: number | string | null;
  bonus_after_micros: number | string | null;
  dry_run: boolean;
};

async function backfillLedger(
  db: SupabaseClient,
  businessId: string,
  runId: string
): Promise<BackfillLedgerRow[]> {
  const { data, error } = await db
    .from("chat_credit_pack_backfill_ledger")
    .select(
      "run_id, kind, grant_id, period_start, credit_before_micros, credit_after_micros, bonus_before_micros, bonus_after_micros, dry_run"
    )
    .eq("business_id", businessId)
    .eq("run_id", runId);
  if (error) throw new Error(`backfillLedger: ${error.message}`);
  return (data ?? []) as BackfillLedgerRow[];
}

type BackfillSnapshotRow = {
  run_id: string;
  grant_id: string | null;
  period_start: string | null;
  credit_micros: number | string | null;
  bonus_spend_micros: number | string | null;
};

async function backfillSnapshot(
  db: SupabaseClient,
  businessId: string,
  runId: string
): Promise<BackfillSnapshotRow[]> {
  const { data, error } = await db
    .from("chat_credit_pack_backfill_snapshot")
    .select("run_id, grant_id, period_start, credit_micros, bonus_spend_micros")
    .eq("business_id", businessId)
    .eq("run_id", runId);
  if (error) throw new Error(`backfillSnapshot: ${error.message}`);
  return (data ?? []) as BackfillSnapshotRow[];
}

async function runBackfill(
  db: SupabaseClient,
  args: { dryRun: boolean; batchSize?: number; afterBusinessId?: string | null }
): Promise<Record<string, unknown>> {
  const rpcArgs: Record<string, unknown> = { p_dry_run: args.dryRun };
  if (args.batchSize !== undefined) rpcArgs.p_batch_size = args.batchSize;
  if (args.afterBusinessId !== undefined) rpcArgs.p_after_business_id = args.afterBusinessId;
  const { data, error } = await db.rpc("backfill_chat_credit_pack_drain", rpcArgs);
  if (error) throw new Error(`backfill_chat_credit_pack_drain: ${error.message}`);
  return data as Record<string, unknown>;
}

async function runBackfillRollback(
  db: SupabaseClient,
  runId: string
): Promise<Record<string, unknown>> {
  const { data, error } = await db.rpc("rollback_chat_credit_pack_backfill", {
    p_run_id: runId
  });
  if (error) throw new Error(`rollback_chat_credit_pack_backfill: ${error.message}`);
  return data as Record<string, unknown>;
}

async function activeCredit(
  db: SupabaseClient,
  businessId: string,
  period?: string
): Promise<number> {
  const args: Record<string, unknown> = { p_business_id: businessId };
  if (period !== undefined) args.p_period_start = period;
  const { data, error } = await db.rpc("chat_active_credit_micros", args);
  if (error) throw new Error(`chat_active_credit_micros: ${error.message}`);
  return Number(data);
}

async function unspentCredit(db: SupabaseClient, businessId: string): Promise<number> {
  const { data, error } = await db.rpc("chat_unspent_credit_micros", {
    p_business_id: businessId
  });
  if (error) throw new Error(`chat_unspent_credit_micros: ${error.message}`);
  return Number(data);
}

async function voidGrant(
  db: SupabaseClient,
  sessionId: string,
  clawbackMicros: number | null
): Promise<Record<string, unknown>> {
  const { data, error } = await db.rpc("void_chat_credit_grant_by_checkout_session", {
    p_checkout_session_id: sessionId,
    p_reason: "refund",
    p_clawback_micros: clawbackMicros
  });
  if (error) throw new Error(`void_chat_credit_grant_by_checkout_session: ${error.message}`);
  return data as Record<string, unknown>;
}

describe("chat credit packs drain FIFO and roll over unspent", () => {
  const db = serviceDb();

  async function freshBusiness(): Promise<string> {
    const id = await seedBusiness(db, "Chat credit pack drain");
    await seedActiveSubscription(db, id);
    return id;
  }

  it("drains mid-period overflow FIFO (BA Fitness numbers, exact)", async () => {
    const businessId = await freshBusiness();
    const first = await grantChat(db, businessId, 5_000_000);
    expect(first.ok).toBe(true);
    const second = await grantChat(db, businessId, 10_000_000);
    expect(second.ok).toBe(true);

    // $22.18 spent on a $10 base with $15 of packs: $12.18 of overflow.
    const row = await record(db, businessId, 22_181_233, STANDARD_BASE + 15_000_000);
    expect(Number(row.spend_micros)).toBe(22_181_233);
    expect(row.fuse_newly_tripped).toBe(false);

    const state = await spendState(db, businessId);
    expect(Number(state?.bonus_spend_micros)).toBe(12_181_233);
    const rows = await grants(db, businessId);
    expect(rows).toHaveLength(2);
    // FIFO: the Oct 12 $5 grant drains first, then the Oct 14 $10 grant.
    expect(Number(rows[0].credit_micros)).toBe(0);
    expect(Number(rows[1].credit_micros)).toBe(2_818_767);
    // Effective cap is base + drained bonus + unspent: $25.00, conserved.
    expect(await activeCredit(db, businessId, PERIOD)).toBe(15_000_000);
    expect(await unspentCredit(db, businessId)).toBe(2_818_767);

    // One more turn over the base: the cap must NOT shrink as the grant
    // drains (the within-period double-subtraction trap would put it at
    // $12.32 instead of $12.82 on a $2.82 balance; here $25.00, not $21.82).
    await record(db, businessId, 1_000_000, STANDARD_BASE + 15_000_000);
    const after = await spendState(db, businessId);
    expect(Number(after?.spend_micros)).toBe(23_181_233);
    expect(Number(after?.bonus_spend_micros)).toBe(13_181_233);
    expect(Number((await grants(db, businessId))[1].credit_micros)).toBe(1_818_767);
    expect(await activeCredit(db, businessId, PERIOD)).toBe(15_000_000);
    expect(after?.fuse_tripped_at).toBeNull();
  });

  it("period rollover keeps only the unspent balance, never the full purchase", async () => {
    const businessId = await freshBusiness();
    await grantChat(db, businessId, 5_000_000);
    await grantChat(db, businessId, 10_000_000);
    await record(db, businessId, 22_181_233, STANDARD_BASE + 15_000_000);

    // Next period: no bonus yet, only the $2.82 left unspent.
    expect(await activeCredit(db, businessId, NEXT_PERIOD)).toBe(2_818_767);
    expect(await spendState(db, businessId, NEXT_PERIOD)).toBeNull();

    // $1 under the base: nothing drains, unspent stays $2.82.
    await record(db, businessId, 1_000_000, STANDARD_BASE + 2_818_767, NEXT_PERIOD);
    expect(Number((await spendState(db, businessId, NEXT_PERIOD))?.bonus_spend_micros)).toBe(0);
    expect(await unspentCredit(db, businessId)).toBe(2_818_767);

    // $11 more takes the period to $12.00: $2.00 of overflow drains the
    // remainder down to $0.82, and the period cap stays $12.82.
    await record(db, businessId, 11_000_000, STANDARD_BASE + 2_818_767, NEXT_PERIOD);
    const state = await spendState(db, businessId, NEXT_PERIOD);
    expect(Number(state?.spend_micros)).toBe(12_000_000);
    expect(Number(state?.bonus_spend_micros)).toBe(2_000_000);
    expect(await unspentCredit(db, businessId)).toBe(818_767);
    expect(await activeCredit(db, businessId, NEXT_PERIOD)).toBe(2_818_767);
    expect(state?.fuse_tripped_at).toBeNull();
  });

  it("Amy Laidlaw: every period under the base leaves the full $5.00 unspent", async () => {
    const businessId = await freshBusiness();
    await grantChat(db, businessId, 5_000_000);
    await record(db, businessId, 4_000_000, STANDARD_BASE + 5_000_000);
    expect(Number((await spendState(db, businessId))?.bonus_spend_micros)).toBe(0);
    expect(await unspentCredit(db, businessId)).toBe(5_000_000);
    expect(await activeCredit(db, businessId, PERIOD)).toBe(5_000_000);
  });

  it("mid-period top-up absorbs prior turn overshoot and clears the fuse", async () => {
    const businessId = await freshBusiness();
    const tripped = await record(db, businessId, 12_000_000, STANDARD_BASE);
    expect(tripped.fuse_newly_tripped).toBe(true);
    expect((await spendState(db, businessId))?.fuse_tripped_at).not.toBeNull();

    // $5 pack lands: $2 of overshoot drains at once, cap $10 -> $15.
    const pack = await grantChat(db, businessId, 5_000_000);
    expect(pack.ok).toBe(true);
    const state = await spendState(db, businessId);
    expect(Number(state?.bonus_spend_micros)).toBe(2_000_000);
    expect((await grants(db, businessId))[0].credit_micros).toBe(3_000_000);
    expect(state?.fuse_tripped_at).toBeNull();
    expect(await activeCredit(db, businessId, PERIOD)).toBe(5_000_000);
  });

  it("settle drains overflow the same way as record", async () => {
    const businessId = await freshBusiness();
    await grantChat(db, businessId, 5_000_000);
    const settled = await settle(db, businessId, 12_000_000, STANDARD_BASE + 5_000_000);
    expect(Number(settled.spend_micros)).toBe(12_000_000);
    expect(settled.fuse_newly_tripped).toBe(false);
    expect(Number((await spendState(db, businessId))?.bonus_spend_micros)).toBe(2_000_000);
    expect(await unspentCredit(db, businessId)).toBe(3_000_000);
  });

  it("starter base is $5 and the tier fallback applies when no base is passed", async () => {
    const businessId = await freshBusiness();
    const { error } = await db.from("businesses").update({ tier: "starter" }).eq("id", businessId);
    if (error) throw new Error(error.message);
    await grantChat(db, businessId, 5_000_000);
    // No p_base_cap_micros: the RPC falls back to the tier case ($5).
    const row = await record(db, businessId, 7_000_000, STARTER_BASE + 5_000_000);
    expect(Number(row.spend_micros)).toBe(7_000_000);
    expect(Number((await spendState(db, businessId))?.bonus_spend_micros)).toBe(2_000_000);
    expect(await unspentCredit(db, businessId)).toBe(3_000_000);
  });

  it("unused credit does not expire past 30 days", async () => {
    const businessId = await freshBusiness();
    // One-time purchases store expires_at NULL; a legacy row with a past
    // expiry must count exactly the same.
    await grantChat(db, businessId, 5_000_000);
    const rows = await grants(db, businessId);
    expect(rows[0].expires_at).toBeNull();
    const { error } = await db
      .from("chat_spend_credit_grants")
      .update({ expires_at: daysFromNow(-40) })
      .eq("id", rows[0].id);
    if (error) throw new Error(error.message);

    await grantChat(db, businessId, 5_000_000);
    const rowsAfter = await grants(db, businessId);
    const { error: error2 } = await db
      .from("chat_spend_credit_grants")
      .update({ expires_at: daysFromNow(-1) })
      .eq("id", rowsAfter[1].id);
    if (error2) throw new Error(error2.message);

    expect(await activeCredit(db, businessId, PERIOD)).toBe(10_000_000);
    expect(await unspentCredit(db, businessId)).toBe(10_000_000);
  });

  it("partly-spent grant past its old expiry counts only the unspent remainder", async () => {
    const businessId = await freshBusiness();
    await grantChat(db, businessId, 5_000_000);
    await grantChat(db, businessId, 10_000_000);

    // BA numbers: $22.18 spent on a $10 base with $15 of packs drains
    // $12.18 FIFO, leaving $2.82 unspent on the second grant.
    await record(db, businessId, 22_181_233, STANDARD_BASE + 15_000_000);
    const drained = await grants(db, businessId);
    expect(Number(drained[0].credit_micros)).toBe(0);
    expect(Number(drained[1].credit_micros)).toBe(2_818_767);

    // Both grants now cross the old 30-day expiry: the $5 grant is fully
    // spent, the $10 grant is partly spent. Legacy rows carry a real
    // expires_at; one-time purchases store NULL, so set it directly.
    const { error } = await db
      .from("chat_spend_credit_grants")
      .update({ expires_at: daysFromNow(-40) })
      .eq("id", drained[0].id);
    if (error) throw new Error(error.message);
    const { error: error2 } = await db
      .from("chat_spend_credit_grants")
      .update({ expires_at: daysFromNow(-1) })
      .eq("id", drained[1].id);
    if (error2) throw new Error(error2.message);

    // Only the unspent remainder counts: the $12.18 already spent must
    // never count twice, in this period or the next.
    expect(await activeCredit(db, businessId, PERIOD)).toBe(15_000_000);
    expect(await unspentCredit(db, businessId)).toBe(2_818_767);
    expect(await activeCredit(db, businessId, NEXT_PERIOD)).toBe(2_818_767);
    const rows = await grants(db, businessId);
    expect(Number(rows[0].credit_micros)).toBe(0);
    expect(Number(rows[1].credit_micros)).toBe(2_818_767);

    // Next period: $12.00 of spend drains $2.00 of the past-expiry
    // remainder, leaving $0.82, and the period cap stays $12.82.
    await record(db, businessId, 12_000_000, STANDARD_BASE + 2_818_767, NEXT_PERIOD);
    const state = await spendState(db, businessId, NEXT_PERIOD);
    expect(Number(state?.spend_micros)).toBe(12_000_000);
    expect(Number(state?.bonus_spend_micros)).toBe(2_000_000);
    expect(await unspentCredit(db, businessId)).toBe(818_767);
    expect(await activeCredit(db, businessId, NEXT_PERIOD)).toBe(2_818_767);
    expect(state?.fuse_tripped_at).toBeNull();
  });

  it("1-arg active credit resolves the current window from the subscription", async () => {
    const businessId = await seedBusiness(db, "Chat credit pack drain");
    // Anchor 10 days ago: the active month-window is the anchor itself
    // (window 0 echoes it verbatim), so spend keyed there is current.
    const anchor = await seedActiveSubscription(db, businessId);
    await grantChat(db, businessId, 5_000_000);
    await record(db, businessId, 12_000_000, STANDARD_BASE + 5_000_000, anchor);
    // $2.00 drained into the active period's bonus, $3.00 left unspent:
    // the 1-arg form must see the same $5.00 total as the 2-arg form.
    expect(await activeCredit(db, businessId)).toBe(5_000_000);
    expect(await activeCredit(db, businessId, anchor)).toBe(5_000_000);
    expect(Number((await spendState(db, businessId, anchor))?.bonus_spend_micros)).toBe(2_000_000);
  });

  it("refund clawback past the remaining balance shrinks the current period bonus", async () => {
    const businessId = await seedBusiness(db, "Chat credit pack drain");
    // Anchor 10 days ago: the active month-window is the anchor itself
    // (window 0 echoes it verbatim), so spend keyed there is current and
    // the clawback's current-period bonus shrink can see it. Recording at
    // the fixed PERIOD would put the drained bonus in a past period, which
    // the clawback deliberately leaves alone.
    const anchor = await seedActiveSubscription(db, businessId);
    const sessionId = `cs_${randomUUID()}`;
    await grantChat(db, businessId, 5_000_000, sessionId);
    await record(db, businessId, 12_000_000, STANDARD_BASE + 5_000_000, anchor);
    expect(Number((await spendState(db, businessId, anchor))?.bonus_spend_micros)).toBe(2_000_000);
    expect(await unspentCredit(db, businessId)).toBe(3_000_000);

    // $4.00 cumulative refund against $3.00 remaining: $1.00 was already
    // spent, so the current period bonus drops $2.00 -> $1.00.
    const result = await voidGrant(db, sessionId, 4_000_000);
    expect(result.ok).toBe(true);
    expect(Number(result.credit_micros_clawed_back)).toBe(3_000_000);
    expect(Number(result.credit_micros_after)).toBe(0);
    expect(Number(result.bonus_micros_reduced)).toBe(1_000_000);
    expect(Number((await spendState(db, businessId, anchor))?.bonus_spend_micros)).toBe(1_000_000);
    expect(await unspentCredit(db, businessId)).toBe(0);
    // Post-clawback period credit is the $1.00 of bonus left, no phantom.
    expect(await activeCredit(db, businessId, anchor)).toBe(1_000_000);
  });

  it("partial clawback inside the remaining balance leaves the bonus alone", async () => {
    const businessId = await seedBusiness(db, "Chat credit pack drain");
    // Same current-window anchoring as the full-clawback test above: the
    // bonus under test must live in the period the clawback resolves, or
    // the test would pass vacuously with the spend in a past period.
    const anchor = await seedActiveSubscription(db, businessId);
    const sessionId = `cs_${randomUUID()}`;
    await grantChat(db, businessId, 5_000_000, sessionId);
    await record(db, businessId, 11_000_000, STANDARD_BASE + 5_000_000, anchor);
    expect(Number((await spendState(db, businessId, anchor))?.bonus_spend_micros)).toBe(1_000_000);

    const result = await voidGrant(db, sessionId, 2_000_000);
    expect(result.ok).toBe(true);
    expect(Number(result.credit_micros_after)).toBe(2_000_000);
    expect(Number(result.bonus_micros_reduced)).toBe(0);
    expect(Number((await spendState(db, businessId, anchor))?.bonus_spend_micros)).toBe(1_000_000);
    expect(await unspentCredit(db, businessId)).toBe(2_000_000);
  });

  it("refund past the remaining balance does not void the grant, so a later refund still claws back", async () => {
    const businessId = await freshBusiness();
    const sessionId = `cs_${randomUUID()}`;
    await grantChat(db, businessId, 5_000_000, sessionId);
    // $12.00 spent on a $10 base: $2.00 of overflow drains, $3.00 remains.
    // The spend sits in the fixed PERIOD, a past window, so only the
    // per-grant drain ledger can attribute the refund: the old code shrank
    // only the current period bonus and voided the grant on the over-balance
    // refund, which skipped the second clawback entirely.
    await record(db, businessId, 12_000_000, STANDARD_BASE + 5_000_000);
    expect(Number((await spendState(db, businessId))?.bonus_spend_micros)).toBe(2_000_000);
    expect(await unspentCredit(db, businessId)).toBe(3_000_000);

    // PO case: buy $5, spend $2, refund $4, then refund to $5.
    const first = await voidGrant(db, sessionId, 4_000_000);
    expect(first.ok).toBe(true);
    expect(first.partial).toBe(true);
    expect(Number(first.credit_micros_clawed_back)).toBe(3_000_000);
    expect(Number(first.credit_micros_after)).toBe(0);
    expect(Number(first.bonus_micros_reduced)).toBe(1_000_000);
    expect(Number((await spendState(db, businessId))?.bonus_spend_micros)).toBe(1_000_000);
    // $4.00 refunded of a $5.00 purchase is NOT a void: the refund watermark
    // is tracked separately from balance exhaustion, so the $1.00 of spent
    // bonus the second refund must claw back is still reachable.
    const afterFirst = (await grants(db, businessId))[0];
    expect(afterFirst.voided_at).toBeNull();
    expect(Number(afterFirst.clawback_micros_watermark)).toBe(4_000_000);
    expect(Number((await drainLedger(db, businessId))[0].drained_micros)).toBe(1_000_000);

    const second = await voidGrant(db, sessionId, 5_000_000);
    expect(second.ok).toBe(true);
    expect(second.partial).toBe(false);
    expect(Number(second.bonus_micros_reduced)).toBe(1_000_000);
    expect(Number((await spendState(db, businessId))?.bonus_spend_micros)).toBe(0);
    const afterSecond = (await grants(db, businessId))[0];
    expect(afterSecond.voided_at).not.toBeNull();
    expect(Number(afterSecond.clawback_micros_watermark)).toBe(5_000_000);
    expect(await unspentCredit(db, businessId)).toBe(0);
    expect(Number((await drainLedger(db, businessId))[0].drained_micros)).toBe(0);

    // A repeat against the voided grant reports already voided, never a
    // second clawback.
    const repeat = await voidGrant(db, sessionId, 5_000_000);
    expect(repeat.ok).toBe(true);
    expect(repeat.already_voided).toBe(true);
  });

  it("concurrent spend and refund cannot deadlock", async () => {
    const businessId = await seedBusiness(db, "Chat credit pack drain");
    const anchor = await seedActiveSubscription(db, businessId);
    const sessionId = `cs_${randomUUID()}`;
    await grantChat(db, businessId, 5_000_000, sessionId);
    // $11.00 already over the $10 base, so every round's record drains and
    // both paths take the business lock and the grant row lock every round:
    // spend takes business lock then grant rows, refund must take them in
    // the same order or the pair deadlocks.
    await record(db, businessId, 11_000_000, STANDARD_BASE + 5_000_000, anchor);
    expect(Number((await spendState(db, businessId, anchor))?.bonus_spend_micros)).toBe(1_000_000);

    for (let round = 1; round <= 8; round += 1) {
      const [spent, refund] = await Promise.all([
        record(db, businessId, 1_000_000, STANDARD_BASE + 5_000_000, anchor),
        voidGrant(db, sessionId, round * 100_000)
      ]);
      expect(Number(spent.spend_micros)).toBe(11_000_000 + round * 1_000_000);
      expect(refund.ok).toBe(true);
    }

    // $19.00 spent, $9.00 of overflow, $0.80 refunded: the $5.00 grant
    // drains to zero no matter the interleave, and the $0.50 of refunds
    // past the drained balance shrinks the bonus to $4.20.
    const state = await spendState(db, businessId, anchor);
    expect(Number(state?.bonus_spend_micros)).toBe(4_200_000);
    const grant = (await grants(db, businessId))[0];
    expect(Number(grant.credit_micros)).toBe(0);
    expect(Number(grant.clawback_micros_watermark)).toBe(800_000);
    expect(grant.voided_at).toBeNull();
    expect(await unspentCredit(db, businessId)).toBe(0);
    expect(await activeCredit(db, businessId, anchor)).toBe(4_200_000);
  });

  it("refund attribution is grant and period specific across periods", async () => {
    const businessId = await freshBusiness();
    const sessionA = `cs_${randomUUID()}`;
    const sessionB = `cs_${randomUUID()}`;
    await grantChat(db, businessId, 5_000_000, sessionA);
    await grantChat(db, businessId, 10_000_000, sessionB);
    const rows = await grants(db, businessId);
    await updateGrant(db, rows[0].id, { purchased_at: "2026-10-01T00:00:00.000Z" });
    await updateGrant(db, rows[1].id, { purchased_at: "2026-10-02T00:00:00.000Z" });

    // October drains $3.00 from grant A; November drains the other $2.00
    // from A. Grant B is never touched.
    await record(db, businessId, 13_000_000, STANDARD_BASE + 15_000_000, PERIOD);
    await record(db, businessId, 12_000_000, STANDARD_BASE + 15_000_000, NEXT_PERIOD);
    expect(Number((await spendState(db, businessId, PERIOD))?.bonus_spend_micros)).toBe(3_000_000);
    expect(Number((await spendState(db, businessId, NEXT_PERIOD))?.bonus_spend_micros)).toBe(
      2_000_000
    );
    const before = await grants(db, businessId);
    expect(Number(before[0].credit_micros)).toBe(0);
    expect(Number(before[1].credit_micros)).toBe(10_000_000);

    // $4.00 refund against A: $4.00 of already-spent money, taken newest
    // period first, $2.00 out of November and $2.00 out of October.
    const first = await voidGrant(db, sessionA, 4_000_000);
    expect(first.ok).toBe(true);
    expect(Number(first.bonus_micros_reduced)).toBe(4_000_000);
    const byPeriod = first.bonus_reduced_by_period as Array<{ micros: number }>;
    expect(Array.isArray(byPeriod)).toBe(true);
    expect(byPeriod).toHaveLength(2);
    expect(byPeriod.reduce((sum, entry) => sum + Number(entry.micros), 0)).toBe(4_000_000);
    expect(Number((await spendState(db, businessId, PERIOD))?.bonus_spend_micros)).toBe(1_000_000);
    expect(Number((await spendState(db, businessId, NEXT_PERIOD))?.bonus_spend_micros)).toBe(0);
    const ledgerA = (await drainLedger(db, businessId)).filter(
      (entry) => entry.grant_id === before[0].id
    );
    expect(ledgerA).toHaveLength(2);
    expect(Number(ledgerA[0].drained_micros)).toBe(1_000_000);
    expect(Number(ledgerA[1].drained_micros)).toBe(0);
    expect(
      (await drainLedger(db, businessId)).filter((entry) => entry.grant_id === before[1].id)
    ).toHaveLength(0);
    expect(Number((await grants(db, businessId))[0].clawback_micros_watermark)).toBe(4_000_000);
    expect((await grants(db, businessId))[0].voided_at).toBeNull();
    expect(Number((await grants(db, businessId))[1].credit_micros)).toBe(10_000_000);

    // Refund A to the full $5.00: the last $1.00 comes out of October, and
    // only then is the grant voided.
    const second = await voidGrant(db, sessionA, 5_000_000);
    expect(second.ok).toBe(true);
    expect(Number(second.bonus_micros_reduced)).toBe(1_000_000);
    expect(Number((await spendState(db, businessId, PERIOD))?.bonus_spend_micros)).toBe(0);
    expect((await grants(db, businessId))[0].voided_at).not.toBeNull();
    expect(
      (await drainLedger(db, businessId)).filter((entry) => entry.grant_id === before[0].id)
    ).toHaveLength(2);
    expect(
      (await drainLedger(db, businessId))
        .filter((entry) => entry.grant_id === before[0].id)
        .every((entry) => Number(entry.drained_micros) === 0)
    ).toBe(true);
  });

  it("bundled membership grants stop counting after expiry while purchased packs never do", async () => {
    const businessId = await freshBusiness();
    await grantChat(db, businessId, 5_000_000, `cs_${randomUUID()}`);
    await grantChat(db, businessId, 5_000_000, `inv_${randomUUID()}:chat:usd_5`);
    await grantChat(db, businessId, 5_000_000, `inv_${randomUUID()}:chat:usd_5`);
    const seeded = await grants(db, businessId);
    expect(seeded).toHaveLength(3);
    await updateGrant(db, seeded[0].id, {
      purchased_at: "2026-10-01T00:00:00.000Z",
      expires_at: daysFromNow(-40)
    });
    await updateGrant(db, seeded[1].id, {
      purchased_at: "2026-10-02T00:00:00.000Z",
      expires_at: daysFromNow(30)
    });
    await updateGrant(db, seeded[2].id, {
      purchased_at: "2026-10-03T00:00:00.000Z",
      expires_at: daysFromNow(-1)
    });

    // Purchased $5.00 with a legacy past expiry still counts (purchased
    // packs never expire); the live bundled $5.00 counts; the expired
    // bundled $5.00 does not.
    expect(await activeCredit(db, businessId, PERIOD)).toBe(10_000_000);
    expect(await unspentCredit(db, businessId)).toBe(10_000_000);

    // $12.00 on a $10 base drains $2.00 FIFO from the purchased grant only.
    await record(db, businessId, 12_000_000, STANDARD_BASE + 10_000_000);
    const afterSpend = await grants(db, businessId);
    expect(Number(afterSpend[0].credit_micros)).toBe(3_000_000);
    expect(Number(afterSpend[1].credit_micros)).toBe(5_000_000);
    expect(Number(afterSpend[2].credit_micros)).toBe(5_000_000);
    expect(await activeCredit(db, businessId, PERIOD)).toBe(10_000_000);
    expect(await unspentCredit(db, businessId)).toBe(8_000_000);

    // Once the live bundled grant's term passes, only the purchased
    // remainder counts, while the drained bonus stays (spent money).
    await updateGrant(db, seeded[1].id, { expires_at: daysFromNow(-1) });
    expect(await activeCredit(db, businessId, PERIOD)).toBe(5_000_000);
    expect(await unspentCredit(db, businessId)).toBe(3_000_000);

    // The next turn drains from the purchased grant only: expired bundled
    // grants are skipped by the drain, never resurrected.
    await record(db, businessId, 1_000_000, STANDARD_BASE + 5_000_000);
    const afterSecondSpend = await grants(db, businessId);
    expect(Number(afterSecondSpend[0].credit_micros)).toBe(2_000_000);
    expect(Number(afterSecondSpend[1].credit_micros)).toBe(5_000_000);
    expect(Number(afterSecondSpend[2].credit_micros)).toBe(5_000_000);
    expect(Number((await spendState(db, businessId))?.bonus_spend_micros)).toBe(3_000_000);
  });

  it("BA Fitness history: packs landing after the spend pay down the prior overflow first", async () => {
    const businessId = await freshBusiness();
    // Sep 18 to Oct 18 2026, BA Fitness spent $22.18 on a $10 base with no
    // packs yet: the fuse trips at the $10 cap with nothing drained.
    const tripped = await record(db, businessId, 22_181_233, STANDARD_BASE);
    expect(tripped.fuse_newly_tripped).toBe(true);
    expect(Number((await spendState(db, businessId))?.bonus_spend_micros)).toBe(0);
    expect((await spendState(db, businessId))?.fuse_tripped_at).not.toBeNull();

    // Oct 12: the $5.00 pack lands and pays down $5.00 of the $12.18 prior
    // overflow first. Cap rises to $15.00, still under the $22.18 spent,
    // so the fuse stays tripped.
    const first = await grantChat(db, businessId, 5_000_000);
    expect(first.ok).toBe(true);
    const afterFirst = await spendState(db, businessId);
    expect(Number(afterFirst?.bonus_spend_micros)).toBe(5_000_000);
    expect(Number((await grants(db, businessId))[0].credit_micros)).toBe(0);
    expect(afterFirst?.fuse_tripped_at).not.toBeNull();
    expect(await activeCredit(db, businessId, PERIOD)).toBe(5_000_000);

    // Oct 14: the $10.00 pack lands and pays down the remaining $7.18 of
    // prior overflow. Exact BA end states: first grant $0, second grant
    // $2.82, period bonus $12.18, fuse clear, cap $25.00.
    const second = await grantChat(db, businessId, 10_000_000);
    expect(second.ok).toBe(true);
    const afterSecond = await spendState(db, businessId);
    expect(Number(afterSecond?.bonus_spend_micros)).toBe(12_181_233);
    const rows = await grants(db, businessId);
    expect(Number(rows[0].credit_micros)).toBe(0);
    expect(Number(rows[1].credit_micros)).toBe(2_818_767);
    expect(afterSecond?.fuse_tripped_at).toBeNull();
    expect(await activeCredit(db, businessId, PERIOD)).toBe(15_000_000);
    expect(await unspentCredit(db, businessId)).toBe(2_818_767);
  });

  it("split backfill: dry-run ledger predicts the exact BA and Amy end states, apply lands them, rollback restores", async () => {
    const baBusiness = await freshBusiness();
    const baFirst = await grantChat(db, baBusiness, 5_000_000, `cs_${randomUUID()}`);
    const baSecond = await grantChat(db, baBusiness, 10_000_000, `cs_${randomUUID()}`);
    expect(baFirst.ok).toBe(true);
    expect(baSecond.ok).toBe(true);
    const baGrants = await grants(db, baBusiness);
    await updateGrant(db, baGrants[0].id, { purchased_at: "2026-10-12T00:00:00.000Z" });
    await updateGrant(db, baGrants[1].id, { purchased_at: "2026-10-14T00:00:00.000Z" });
    // Pre-drain production state: spend recorded, nothing drained.
    await seedSpendRow(db, baBusiness, "2026-09-18T00:00:00.000Z", 22_181_233);
    await seedSpendRow(db, baBusiness, "2026-10-18T00:00:00.000Z", 4_000_000);

    const amyBusiness = await freshBusiness();
    await grantChat(db, amyBusiness, 5_000_000, `cs_${randomUUID()}`);
    const amyGrants = await grants(db, amyBusiness);
    await updateGrant(db, amyGrants[0].id, { purchased_at: "2026-10-27T00:00:00.000Z" });
    await seedSpendRow(db, amyBusiness, "2026-10-27T00:00:00.000Z", 1_000_000);

    // Batching is bounded: one business per call, with a cursor to continue.
    const batchOne = await runBackfill(db, { dryRun: true, batchSize: 1 });
    expect(batchOne.ok).toBe(true);
    expect(batchOne.dry_run).toBe(true);
    expect(Number(batchOne.businesses_processed)).toBe(1);
    expect(batchOne.next_after_business_id).not.toBeNull();

    // Dry run: the ledger predicts the exact end states and nothing moves.
    const dry = await runBackfill(db, { dryRun: true, batchSize: 100 });
    expect(dry.ok).toBe(true);
    expect(dry.dry_run).toBe(true);
    expect(Number(dry.total_drained_micros)).toBeGreaterThanOrEqual(12_181_233);
    const dryRunId = dry.run_id as string;
    expect(typeof dryRunId).toBe("string");
    const baDryLedger = await backfillLedger(db, baBusiness, dryRunId);
    const baDryGrants = baDryLedger.filter((entry) => entry.kind === "grant");
    expect(baDryGrants).toHaveLength(2);
    const dryFirst = baDryGrants.find((entry) => Number(entry.credit_before_micros) === 5_000_000);
    expect(dryFirst).toBeDefined();
    expect(Number(dryFirst?.credit_after_micros)).toBe(0);
    const drySecond = baDryGrants.find(
      (entry) => Number(entry.credit_before_micros) === 10_000_000
    );
    expect(drySecond).toBeDefined();
    expect(Number(drySecond?.credit_after_micros)).toBe(2_818_767);
    const baDryPeriods = baDryLedger.filter((entry) => entry.kind === "period");
    expect(baDryPeriods).toHaveLength(2);
    const sep = baDryPeriods.find((entry) => (entry.period_start ?? "").startsWith("2026-09-18"));
    expect(sep).toBeDefined();
    expect(Number(sep?.bonus_after_micros)).toBe(12_181_233);
    const oct = baDryPeriods.find((entry) => (entry.period_start ?? "").startsWith("2026-10-18"));
    expect(oct).toBeDefined();
    expect(Number(oct?.bonus_after_micros)).toBe(0);
    const amyDryLedger = (await backfillLedger(db, amyBusiness, dryRunId)).filter(
      (entry) => entry.kind === "grant"
    );
    expect(amyDryLedger).toHaveLength(1);
    expect(Number(amyDryLedger[0].credit_after_micros)).toBe(5_000_000);
    // The dry run wrote the rollback snapshot of the pre-state, and moved
    // no money: grants undrained, bonuses zero, no drain attribution.
    expect((await backfillSnapshot(db, baBusiness, dryRunId)).length).toBeGreaterThan(0);
    expect(Number((await grants(db, baBusiness))[0].credit_micros)).toBe(5_000_000);
    expect(Number((await grants(db, baBusiness))[1].credit_micros)).toBe(10_000_000);
    expect(Number((await spendState(db, baBusiness, "2026-09-18T00:00:00.000Z"))?.bonus_spend_micros)).toBe(0);
    expect(await drainLedger(db, baBusiness)).toHaveLength(0);

    // Apply: the exact end states land.
    const applied = await runBackfill(db, { dryRun: false, batchSize: 100 });
    expect(applied.ok).toBe(true);
    expect(applied.dry_run).toBe(false);
    const applyRunId = applied.run_id as string;
    const baAfter = await grants(db, baBusiness);
    expect(Number(baAfter[0].credit_micros)).toBe(0);
    expect(Number(baAfter[1].credit_micros)).toBe(2_818_767);
    expect(
      Number((await spendState(db, baBusiness, "2026-09-18T00:00:00.000Z"))?.bonus_spend_micros)
    ).toBe(12_181_233);
    expect(
      Number((await spendState(db, baBusiness, "2026-10-18T00:00:00.000Z"))?.bonus_spend_micros)
    ).toBe(0);
    expect(Number((await grants(db, amyBusiness))[0].credit_micros)).toBe(5_000_000);
    // The apply also recorded the drain attribution the refund path needs.
    const baLedger = await drainLedger(db, baBusiness);
    expect(baLedger).toHaveLength(2);
    const baLedgerFirst = baLedger.find((entry) => entry.grant_id === baGrants[0].id);
    const baLedgerSecond = baLedger.find((entry) => entry.grant_id === baGrants[1].id);
    expect(Number(baLedgerFirst?.drained_micros)).toBe(5_000_000);
    expect(Number(baLedgerSecond?.drained_micros)).toBe(7_181_233);

    // A second apply is a no-op for these businesses.
    await runBackfill(db, { dryRun: false, batchSize: 100 });
    expect(Number((await grants(db, baBusiness))[0].credit_micros)).toBe(0);
    expect(Number((await grants(db, baBusiness))[1].credit_micros)).toBe(2_818_767);

    // Rollback restores the pre-backfill balances from the snapshot.
    const rolledBack = await runBackfillRollback(db, applyRunId);
    expect(rolledBack.ok).toBe(true);
    expect(Number((await grants(db, baBusiness))[0].credit_micros)).toBe(5_000_000);
    expect(Number((await grants(db, baBusiness))[1].credit_micros)).toBe(10_000_000);
    expect(
      Number((await spendState(db, baBusiness, "2026-09-18T00:00:00.000Z"))?.bonus_spend_micros)
    ).toBe(0);
    expect(Number((await grants(db, amyBusiness))[0].credit_micros)).toBe(5_000_000);
    expect(await drainLedger(db, baBusiness)).toHaveLength(2);
    expect(
      (await drainLedger(db, baBusiness)).every((entry) => Number(entry.drained_micros) === 0)
    ).toBe(true);
  });
});
