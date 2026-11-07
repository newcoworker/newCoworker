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
    .select("id, credit_micros, credit_micros_purchased, expires_at, voided_at, purchased_at")
    .eq("business_id", businessId)
    .order("purchased_at", { ascending: true })
    .order("id", { ascending: true });
  if (error) throw new Error(`grants: ${error.message}`);
  return (data ?? []) as GrantRow[];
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
});
