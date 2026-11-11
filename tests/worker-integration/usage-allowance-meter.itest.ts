import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { seedBusiness, serviceDb } from "./harness";

/**
 * The shared allowance meter, against the local database.
 *
 * Proves the three surfaces cannot drift: sms_billing_window_usage and
 * usage_allowance_snapshot return the same sent total. A send that crosses
 * the plan cap splits onto the plan and then the packs, in expiry order,
 * using the same fractional units the ledger stores. A failed send refunds
 * the grants that charge actually debited.
 *
 * The BA Fitness shape (6,353 sent, plan 5,000, pack paid 1,332, 21 over)
 * is synthetic. Nothing here writes to a production tenant.
 */

describe("usage allowance meter (SQL)", () => {
  let db: SupabaseClient;

  beforeAll(() => {
    db = serviceDb();
  });

  async function makeStarter(name: string): Promise<string> {
    const id = await seedBusiness(db, name);
    const { error } = await db
      .from("businesses")
      .update({ tier: "starter", phone: "+16025550100", timezone: "America/Phoenix" })
      .eq("id", id);
    if (error) throw new Error(error.message);
    return id;
  }

  async function seedUnits(businessId: string, units: number): Promise<void> {
    const today = new Date().toISOString().slice(0, 10);
    const { error } = await db.from("daily_usage").upsert(
      {
        business_id: businessId,
        usage_date: today,
        voice_minutes_used: 0,
        sms_sent: Math.ceil(units),
        sms_text_units: units,
        calls_made: 0,
        peak_concurrent_calls: 0,
        updated_at: new Date().toISOString()
      },
      { onConflict: "business_id,usage_date" }
    );
    if (error) throw new Error(error.message);
  }

  async function grantSms(
    businessId: string,
    purchased: number,
    remaining: number,
    expiresInDays: number
  ): Promise<string> {
    const id = randomUUID();
    const { error } = await db.from("sms_bonus_grants").insert({
      id,
      business_id: businessId,
      stripe_checkout_session_id: `cs_${id}`,
      texts_purchased: purchased,
      texts_remaining: remaining,
      purchased_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + expiresInDays * 24 * 3600 * 1000).toISOString()
    });
    if (error) throw new Error(error.message);
    return id;
  }

  async function remaining(grantId: string): Promise<number> {
    const { data, error } = await db
      .from("sms_bonus_grants")
      .select("texts_remaining")
      .eq("id", grantId)
      .single();
    if (error) throw new Error(error.message);
    return Number((data as { texts_remaining: number }).texts_remaining);
  }

  it("splits the crossing send and reports one total from both RPCs", async () => {
    const id = await makeStarter("Allowance split");
    await seedUnits(id, 149);
    const pack = await grantSms(id, 10, 10, 7);

    const { data, error } = await db.rpc("try_reserve_sms_outbound_slot", {
      p_business_id: id,
      p_text_units: 3
    });
    expect(error).toBeNull();
    expect(data).toMatchObject({
      ok: true,
      source: "split",
      plan_units: 1,
      pack_units: 2,
      overage_units: 0
    });
    expect(await remaining(pack)).toBe(8);

    const { data: snap, error: snapErr } = await db.rpc("usage_allowance_snapshot", {
      p_business_id: id,
      p_resource: "sms"
    });
    expect(snapErr).toBeNull();
    const row = snap as {
      sent_units: number;
      plan_used: number;
      pack_used: number;
      overage_units: number;
      plan_cap: number;
    };
    expect(Number(row.sent_units)).toBe(152);
    expect(Number(row.plan_used)).toBe(150);
    expect(Number(row.pack_used)).toBe(2);
    expect(Number(row.overage_units)).toBe(0);
    expect(Number(row.plan_cap)).toBe(150);

    const { data: usage, error: usageErr } = await db.rpc("sms_billing_window_usage", {
      p_business_id: id
    });
    expect(usageErr).toBeNull();
    expect(Number((usage as { sms_text_units: number }).sms_text_units)).toBe(Number(row.sent_units));
  });

  it("refunds the pack that was debited, including a fractional MMS unit", async () => {
    const id = await makeStarter("Allowance refund");
    await seedUnits(id, 150);
    const early = await grantSms(id, 5, 1, 1);
    const later = await grantSms(id, 10, 10, 10);

    const { data, error } = await db.rpc("try_reserve_sms_outbound_slot", {
      p_business_id: id,
      p_text_units: 2.2
    });
    expect(error).toBeNull();
    const reserved = data as { ok: boolean; charge_id: string; source: string };
    expect(reserved.ok).toBe(true);
    expect(reserved.source).toBe("bonus");
    expect(await remaining(early)).toBeCloseTo(0, 5);
    expect(await remaining(later)).toBeCloseTo(8.8, 5);

    const { error: relErr } = await db.rpc("release_sms_outbound_slot", {
      p_business_id: id,
      p_refund_bonus: true,
      p_text_units: 2.2,
      p_charge_id: reserved.charge_id
    });
    expect(relErr).toBeNull();
    expect(await remaining(early)).toBeCloseTo(1, 5);
    expect(await remaining(later)).toBeCloseTo(10, 5);
  });

  it("refuses when the packs cannot cover the remainder and does not debit them", async () => {
    const id = await makeStarter("Allowance refuse");
    await seedUnits(id, 150);
    const pack = await grantSms(id, 5, 1, 3);

    const { data, error } = await db.rpc("try_reserve_sms_outbound_slot", {
      p_business_id: id,
      p_text_units: 2.2
    });
    expect(error).toBeNull();
    expect(data).toMatchObject({ ok: false, reason: "monthly_sms_limit" });
    expect(await remaining(pack)).toBe(1);
  });

  it("reproduces the disagreed totals as one snapshot: 6353 sent, 21 over", async () => {
    const id = await seedBusiness(db, "Allowance BA shape");
    await seedUnits(id, 6353);
    await grantSms(id, 2500, 1168, 30);

    const { data, error } = await db.rpc("usage_allowance_snapshot", {
      p_business_id: id,
      p_resource: "sms"
    });
    expect(error).toBeNull();
    const row = data as {
      sent_units: number;
      plan_used: number;
      plan_cap: number;
      pack_used: number;
      overage_units: number;
      packs: Array<{ remaining: number; purchased: number; expires_at: string }>;
    };
    expect(Number(row.sent_units)).toBe(6353);
    expect(Number(row.plan_cap)).toBe(5000);
    expect(Number(row.plan_used)).toBe(5000);
    expect(Number(row.pack_used)).toBe(1332);
    expect(Number(row.overage_units)).toBe(21);
    expect(Number(row.packs[0].purchased)).toBe(2500);
    expect(Number(row.packs[0].remaining)).toBe(1168);

    const { data: usage } = await db.rpc("sms_billing_window_usage", { p_business_id: id });
    expect(Number((usage as { sms_text_units: number }).sms_text_units)).toBe(6353);
    expect(Number((usage as { overage_units: number }).overage_units)).toBe(21);
  });

  it("clears expiry on unused packs and does not restore a spent balance", async () => {
    const id = await seedBusiness(db, "Allowance pack expiry backfill");
    const future = "2026-12-08T00:00:00.000Z";
    const past = "2020-01-01T00:00:00.000Z";
    const { error: smsErr } = await db.from("sms_bonus_grants").insert([
      {
        business_id: id,
        stripe_checkout_session_id: `cs_ba_${id}`,
        texts_purchased: 2000,
        texts_remaining: 1500,
        expires_at: future
      },
      {
        business_id: id,
        stripe_checkout_session_id: `cs_past_left_${id}`,
        texts_purchased: 500,
        texts_remaining: 400,
        expires_at: past
      },
      {
        business_id: id,
        stripe_checkout_session_id: `cs_spent_${id}`,
        texts_purchased: 2000,
        texts_remaining: 0,
        expires_at: past
      },
      {
        business_id: id,
        stripe_checkout_session_id: `cs_void_${id}`,
        texts_purchased: 2000,
        texts_remaining: 2000,
        expires_at: past,
        voided_at: past
      }
    ]);
    if (smsErr) throw new Error(smsErr.message);

    const { error: clearErr } = await db.rpc("clear_additional_pack_expiry");
    expect(clearErr).toBeNull();

    const { data, error } = await db
      .from("sms_bonus_grants")
      .select("stripe_checkout_session_id, texts_remaining, expires_at, voided_at")
      .eq("business_id", id);
    if (error) throw new Error(error.message);
    const bySession = new Map(
      (data as Array<{
        stripe_checkout_session_id: string;
        texts_remaining: number;
        expires_at: string | null;
        voided_at: string | null;
      }>).map((row) => [row.stripe_checkout_session_id, row])
    );

    const ba = bySession.get(`cs_ba_${id}`);
    expect(Number(ba?.texts_remaining)).toBe(1500);
    expect(ba?.expires_at).toBeNull();

    const leftover = bySession.get(`cs_past_left_${id}`);
    expect(Number(leftover?.texts_remaining)).toBe(400);
    expect(leftover?.expires_at).toBeNull();

    const spent = bySession.get(`cs_spent_${id}`);
    expect(Number(spent?.texts_remaining)).toBe(0);
    expect(spent?.expires_at).not.toBeNull();

    const voided = bySession.get(`cs_void_${id}`);
    expect(Number(voided?.texts_remaining)).toBe(2000);
    expect(voided?.voided_at).not.toBeNull();
    expect(voided?.expires_at).not.toBeNull();
  });

  it("keeps a pre-anchor charge out of the new window", async () => {
    const id = await makeStarter("Allowance anchor");
    const start = new Date();
    start.setUTCHours(15, 0, 0, 0);
    if (start.getTime() > Date.now()) start.setUTCDate(start.getUTCDate() - 1);
    const { error: subErr } = await db.from("subscriptions").insert({
      id: randomUUID(),
      business_id: id,
      tier: "starter",
      status: "active",
      stripe_subscription_id: `sub_${randomUUID()}`,
      stripe_current_period_start: start.toISOString()
    });
    if (subErr) throw new Error(subErr.message);

    const morning = new Date(start.getTime() - 60 * 60 * 1000).toISOString();
    const afternoon = new Date(start.getTime() + 60 * 1000).toISOString();
    const { error: chargeErr } = await db.from("usage_meter_charges").insert([
      {
        business_id: id,
        resource: "sms",
        created_at: morning,
        window_start: new Date(start.getTime() - 30 * 24 * 3600 * 1000).toISOString(),
        units: 10,
        plan_units: 10,
        overage_units: 0,
        grant_debits: [],
        source: "reserve",
        status: "settled"
      },
      {
        business_id: id,
        resource: "sms",
        created_at: afternoon,
        window_start: start.toISOString(),
        units: 4,
        plan_units: 4,
        overage_units: 0,
        grant_debits: [],
        source: "reserve",
        status: "settled"
      }
    ]);
    if (chargeErr) throw new Error(chargeErr.message);

    const { data, error } = await db.rpc("usage_allowance_snapshot", {
      p_business_id: id,
      p_resource: "sms"
    });
    expect(error).toBeNull();
    expect(Number((data as { sent_units: number }).sent_units)).toBe(4);
  });

  it("pays prior AI overflow before the new pack raises the cap, and purchased credit does not expire", async () => {
    const id = await seedBusiness(db, "Allowance chat paydown");
    const windowStart = new Date(Date.now() - 5 * 24 * 3600 * 1000);
    windowStart.setUTCHours(12, 0, 0, 0);
    const { error: subErr } = await db.from("subscriptions").insert({
      id: randomUUID(),
      business_id: id,
      tier: "standard",
      status: "active",
      stripe_subscription_id: `sub_${randomUUID()}`,
      stripe_current_period_start: windowStart.toISOString()
    });
    if (subErr) throw new Error(subErr.message);

    const prior = new Date(windowStart.getTime() - 40 * 24 * 3600 * 1000).toISOString();
    const { error: spendErr } = await db.rpc("owner_chat_record_spend", {
      p_business_id: id,
      p_period_start: prior,
      p_cost_micros: 12_000_000,
      p_cap_micros: 10_000_000
    });
    if (spendErr) throw new Error(spendErr.message);

    const sessionId = `cs_${randomUUID()}`;
    const { data: granted, error: grantErr } = await db.rpc("apply_chat_credit_grant_from_checkout", {
      p_business_id: id,
      p_checkout_session_id: sessionId,
      p_credit_micros: 5_000_000,
      p_expires_at: null
    });
    expect(grantErr).toBeNull();
    expect(granted).toMatchObject({ ok: true, duplicate: false });

    const { data: grant, error: readErr } = await db
      .from("chat_spend_credit_grants")
      .select("credit_micros, expires_at")
      .eq("stripe_checkout_session_id", sessionId)
      .single();
    if (readErr) throw new Error(readErr.message);
    const row = grant as { credit_micros: number; expires_at: string | null };
    expect(Number(row.credit_micros)).toBe(3_000_000);
    expect(row.expires_at).toBeNull();

    const { data: active, error: activeErr } = await db.rpc("chat_active_credit_micros", {
      p_business_id: id
    });
    expect(activeErr).toBeNull();
    expect(Number(active)).toBe(3_000_000);

    const { data: charges, error: chargeErr } = await db
      .from("usage_meter_charges")
      .select("source, units")
      .eq("business_id", id)
      .eq("resource", "chat")
      .eq("source", "overflow_paydown");
    if (chargeErr) throw new Error(chargeErr.message);
    expect(charges).toHaveLength(1);
    expect(Number((charges?.[0] as { units: number }).units)).toBe(2_000_000);
  });
});
