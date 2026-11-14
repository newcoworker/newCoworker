import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { seedBusiness, serviceDb } from "./harness";

/**
 * Chat credit on the shared allowance meter.
 *
 * A new pack pays prior billing windows' uncovered overflow first, oldest
 * window first. Only the leftover raises the current cap. A second pack
 * does not pay overflow the first pack already paid.
 *
 * Bundled membership credit (inv_ session ids) and purchased bonus credit
 * both store a null expiry, even when the caller passes a date. A legacy
 * bundled row with leftover units becomes spendable again when
 * clear_additional_pack_expiry() runs. A spent row and a voided row keep
 * their old date. Current-window spend is attributed on a charge and does
 * not decrement credit_micros (that would shrink the fuse cap mid-period).
 *
 * Nothing here writes to a production tenant.
 */

const BASE = 10_000_000;

describe("chat credit FIFO paydown and never-expiring bundled credit", () => {
  let db: SupabaseClient;

  beforeAll(() => {
    db = serviceDb();
  });

  async function seedStandard(name: string, windowStart: Date): Promise<string> {
    const id = await seedBusiness(db, name);
    const { error } = await db.from("subscriptions").insert({
      id: randomUUID(),
      business_id: id,
      tier: "standard",
      status: "active",
      stripe_subscription_id: `sub_${randomUUID()}`,
      stripe_current_period_start: windowStart.toISOString()
    });
    if (error) throw new Error(error.message);
    return id;
  }

  function windowAnchor(): Date {
    const start = new Date(Date.now() - 5 * 24 * 3600 * 1000);
    start.setUTCHours(12, 0, 0, 0);
    return start;
  }

  it("pays the oldest prior window first, and a second pack does not repay it", async () => {
    const windowStart = windowAnchor();
    const id = await seedStandard("Chat FIFO paydown", windowStart);
    const older = new Date(windowStart.getTime() - 70 * 24 * 3600 * 1000).toISOString();
    const newer = new Date(windowStart.getTime() - 40 * 24 * 3600 * 1000).toISOString();

    const { error: olderErr } = await db.rpc("owner_chat_record_spend", {
      p_business_id: id,
      p_period_start: older,
      p_cost_micros: 12_000_000,
      p_cap_micros: BASE
    });
    if (olderErr) throw new Error(olderErr.message);
    const { error: newerErr } = await db.rpc("owner_chat_record_spend", {
      p_business_id: id,
      p_period_start: newer,
      p_cost_micros: 14_000_000,
      p_cap_micros: BASE
    });
    if (newerErr) throw new Error(newerErr.message);

    const firstSession = `cs_${randomUUID()}`;
    const { error: firstErr } = await db.rpc("apply_chat_credit_grant_from_checkout", {
      p_business_id: id,
      p_checkout_session_id: firstSession,
      p_credit_micros: 7_000_000,
      p_expires_at: new Date(Date.now() - 24 * 3600 * 1000).toISOString()
    });
    if (firstErr) throw new Error(firstErr.message);

    const { data: first, error: firstRead } = await db
      .from("chat_spend_credit_grants")
      .select("id, credit_micros, expires_at")
      .eq("stripe_checkout_session_id", firstSession)
      .single();
    if (firstRead) throw new Error(firstRead.message);
    const firstRow = first as { id: string; credit_micros: number; expires_at: string | null };
    // Older window uncovered $2, newer uncovered $4. The $7 pack pays $2 then
    // $4 and keeps $1. The passed expiry is ignored.
    expect(Number(firstRow.credit_micros)).toBe(1_000_000);
    expect(firstRow.expires_at).toBeNull();

    const { data: charges, error: chargeErr } = await db
      .from("usage_meter_charges")
      .select("window_start, units")
      .eq("business_id", id)
      .eq("resource", "chat")
      .eq("source", "overflow_paydown")
      .order("window_start", { ascending: true });
    if (chargeErr) throw new Error(chargeErr.message);
    const paydowns = charges as Array<{ window_start: string; units: number }>;
    expect(paydowns).toHaveLength(2);
    expect(new Date(paydowns[0].window_start).toISOString()).toBe(new Date(older).toISOString());
    expect(Number(paydowns[0].units)).toBe(2_000_000);
    expect(new Date(paydowns[1].window_start).toISOString()).toBe(new Date(newer).toISOString());
    expect(Number(paydowns[1].units)).toBe(4_000_000);

    const secondSession = `cs_${randomUUID()}`;
    const { error: secondErr } = await db.rpc("apply_chat_credit_grant_from_checkout", {
      p_business_id: id,
      p_checkout_session_id: secondSession,
      p_credit_micros: 3_000_000,
      p_expires_at: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString()
    });
    if (secondErr) throw new Error(secondErr.message);

    const { data: both, error: bothErr } = await db
      .from("chat_spend_credit_grants")
      .select("stripe_checkout_session_id, credit_micros, expires_at")
      .eq("business_id", id);
    if (bothErr) throw new Error(bothErr.message);
    const bySession = new Map(
      (
        both as Array<{
          stripe_checkout_session_id: string;
          credit_micros: number;
          expires_at: string | null;
        }>
      ).map((row) => [row.stripe_checkout_session_id, row])
    );
    expect(Number(bySession.get(firstSession)?.credit_micros)).toBe(1_000_000);
    expect(Number(bySession.get(secondSession)?.credit_micros)).toBe(3_000_000);
    expect(bySession.get(secondSession)?.expires_at).toBeNull();

    const { data: active, error: activeErr } = await db.rpc("chat_active_credit_micros", {
      p_business_id: id
    });
    if (activeErr) throw new Error(activeErr.message);
    expect(Number(active)).toBe(4_000_000);
  });

  it("keeps bundled and purchased credit after a past date, and does not drain the grant during the current window", async () => {
    const windowStart = windowAnchor();
    const id = await seedStandard("Chat bundled never expires", windowStart);
    const past = new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString();
    const bundledSession = `inv_${randomUUID()}:chat:usd_5`;
    const purchasedSession = `cs_${randomUUID()}`;

    const { error: bundledErr } = await db.rpc("apply_chat_credit_grant_from_checkout", {
      p_business_id: id,
      p_checkout_session_id: bundledSession,
      p_credit_micros: 5_000_000,
      p_expires_at: past
    });
    if (bundledErr) throw new Error(bundledErr.message);
    const { error: purchasedErr } = await db.rpc("apply_chat_credit_grant_from_checkout", {
      p_business_id: id,
      p_checkout_session_id: purchasedSession,
      p_credit_micros: 2_000_000,
      p_expires_at: past
    });
    if (purchasedErr) throw new Error(purchasedErr.message);

    const { error: spendErr } = await db.rpc("owner_chat_record_spend", {
      p_business_id: id,
      p_period_start: windowStart.toISOString(),
      p_cost_micros: 12_000_000,
      p_cap_micros: BASE + 7_000_000
    });
    if (spendErr) throw new Error(spendErr.message);

    const { data: grants, error: grantErr } = await db
      .from("chat_spend_credit_grants")
      .select("stripe_checkout_session_id, credit_micros, expires_at")
      .eq("business_id", id);
    if (grantErr) throw new Error(grantErr.message);
    const bySession = new Map(
      (
        grants as Array<{
          stripe_checkout_session_id: string;
          credit_micros: number;
          expires_at: string | null;
        }>
      ).map((row) => [row.stripe_checkout_session_id, row])
    );
    expect(Number(bySession.get(bundledSession)?.credit_micros)).toBe(5_000_000);
    expect(bySession.get(bundledSession)?.expires_at).toBeNull();
    expect(Number(bySession.get(purchasedSession)?.credit_micros)).toBe(2_000_000);
    expect(bySession.get(purchasedSession)?.expires_at).toBeNull();

    const { data: active, error: activeErr } = await db.rpc("chat_active_credit_micros", {
      p_business_id: id
    });
    if (activeErr) throw new Error(activeErr.message);
    expect(Number(active)).toBe(7_000_000);

    const { data: snap, error: snapErr } = await db.rpc("usage_allowance_snapshot", {
      p_business_id: id,
      p_resource: "chat"
    });
    if (snapErr) throw new Error(snapErr.message);
    const packs = (snap as { packs: Array<{ remaining: number; expires_at: string | null }> }).packs;
    expect(packs).toHaveLength(2);
    const remaining = packs.reduce((sum, pack) => sum + Number(pack.remaining), 0);
    // $12 spend on a $10 plan attributes $2 to packs. The grant rows stay put.
    expect(remaining).toBe(5_000_000);
    expect(packs.every((pack) => pack.expires_at == null)).toBe(true);
  });

  it("clears a legacy bundled chat date when units remain, and leaves a spent or voided row", async () => {
    const id = await seedBusiness(db, "Chat legacy bundled expiry");
    const past = "2020-01-01T00:00:00.000Z";
    const held = "2020-06-01T00:00:00.000Z";
    const { error: insertErr } = await db.from("chat_spend_credit_grants").insert([
      {
        business_id: id,
        stripe_checkout_session_id: `inv_${id}:chat:leftover`,
        credit_micros_purchased: 5_000_000,
        credit_micros: 2_500_000,
        expires_at: past,
        pause_held_expires_at: held
      },
      {
        business_id: id,
        stripe_checkout_session_id: `inv_${id}:chat:spent`,
        credit_micros_purchased: 5_000_000,
        credit_micros: 0,
        expires_at: past
      },
      {
        business_id: id,
        stripe_checkout_session_id: `inv_${id}:chat:void`,
        credit_micros_purchased: 5_000_000,
        credit_micros: 5_000_000,
        expires_at: past,
        voided_at: past
      }
    ]);
    if (insertErr) throw new Error(insertErr.message);

    const { error: clearErr } = await db.rpc("clear_additional_pack_expiry");
    if (clearErr) throw new Error(clearErr.message);

    const { data, error } = await db
      .from("chat_spend_credit_grants")
      .select("stripe_checkout_session_id, credit_micros, expires_at, pause_held_expires_at, voided_at")
      .eq("business_id", id);
    if (error) throw new Error(error.message);
    const bySession = new Map(
      (
        data as Array<{
          stripe_checkout_session_id: string;
          credit_micros: number;
          expires_at: string | null;
          pause_held_expires_at: string | null;
          voided_at: string | null;
        }>
      ).map((row) => [row.stripe_checkout_session_id, row])
    );

    const leftover = bySession.get(`inv_${id}:chat:leftover`);
    expect(Number(leftover?.credit_micros)).toBe(2_500_000);
    expect(leftover?.expires_at).toBeNull();
    expect(leftover?.pause_held_expires_at).toBeNull();

    const spent = bySession.get(`inv_${id}:chat:spent`);
    expect(Number(spent?.credit_micros)).toBe(0);
    expect(spent?.expires_at).not.toBeNull();

    const voided = bySession.get(`inv_${id}:chat:void`);
    expect(voided?.voided_at).not.toBeNull();
    expect(voided?.expires_at).not.toBeNull();
    expect(Number(voided?.credit_micros)).toBe(5_000_000);

    const { data: active, error: activeErr } = await db.rpc("chat_active_credit_micros", {
      p_business_id: id
    });
    if (activeErr) throw new Error(activeErr.message);
    expect(Number(active)).toBe(2_500_000);
  });
});
