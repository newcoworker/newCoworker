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

  it("counts the renewal-morning charge and ignores the hour after the anchor", async () => {
    const id = await makeStarter("Allowance renewal morning");
    // Ten days back, at 15:00 UTC, so the current window always contains
    // "now" and the renewal morning is that window's end date. Fixed 2026
    // dates would miss the window once the clock passed them.
    const anchor = new Date();
    anchor.setUTCDate(anchor.getUTCDate() - 10);
    anchor.setUTCHours(15, 0, 0, 0);
    const renewal = new Date(anchor);
    renewal.setUTCMonth(renewal.getUTCMonth() + 1);
    const mid = new Date(anchor.getTime() + 2 * 24 * 3600 * 1000);
    mid.setUTCHours(12, 0, 0, 0);
    const renewalMorning = new Date(renewal);
    renewalMorning.setUTCHours(10, 0, 0, 0);
    const afterAnchor = new Date(renewal);
    afterAnchor.setUTCHours(16, 0, 0, 0);
    const { error: subErr } = await db.from("subscriptions").insert({
      id: randomUUID(),
      business_id: id,
      tier: "starter",
      status: "active",
      stripe_subscription_id: `sub_${randomUUID()}`,
      stripe_current_period_start: anchor.toISOString()
    });
    if (subErr) throw new Error(subErr.message);
    const { error: chargeErr } = await db.from("usage_meter_charges").insert([
      {
        business_id: id,
        resource: "sms",
        created_at: mid.toISOString(),
        window_start: anchor.toISOString(),
        units: 3,
        plan_units: 3,
        overage_units: 0,
        grant_debits: [],
        source: "reserve",
        status: "settled"
      },
      {
        business_id: id,
        resource: "sms",
        created_at: renewalMorning.toISOString(),
        window_start: anchor.toISOString(),
        units: 7,
        plan_units: 7,
        overage_units: 0,
        grant_debits: [],
        source: "reserve",
        status: "settled"
      },
      {
        business_id: id,
        resource: "sms",
        created_at: afterAnchor.toISOString(),
        window_start: renewal.toISOString(),
        units: 9,
        plan_units: 9,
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
    expect(Number((data as { sent_units: number }).sent_units)).toBe(10);
  });

  it("releases a charge against the day it was written, not today", async () => {
    const id = await makeStarter("Allowance release day");
    const written = new Date();
    written.setUTCDate(written.getUTCDate() - 1);
    written.setUTCHours(23, 30, 0, 0);
    const writtenDate = written.toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    const chargeId = randomUUID();
    const { error: usageErr } = await db.from("daily_usage").insert([
      {
        business_id: id,
        usage_date: writtenDate,
        voice_minutes_used: 0,
        sms_sent: 1,
        sms_text_units: 4,
        calls_made: 0,
        peak_concurrent_calls: 0,
        updated_at: written.toISOString()
      },
      {
        business_id: id,
        usage_date: today,
        voice_minutes_used: 0,
        sms_sent: 2,
        sms_text_units: 2,
        calls_made: 0,
        peak_concurrent_calls: 0,
        updated_at: new Date().toISOString()
      }
    ]);
    if (usageErr) throw new Error(usageErr.message);
    const { error: chargeErr } = await db.from("usage_meter_charges").insert({
      id: chargeId,
      business_id: id,
      resource: "sms",
      created_at: written.toISOString(),
      window_start: written.toISOString(),
      units: 4,
      plan_units: 4,
      overage_units: 0,
      grant_debits: [],
      source: "reserve",
      status: "settled"
    });
    if (chargeErr) throw new Error(chargeErr.message);

    const { error: releaseErr } = await db.rpc("release_sms_outbound_slot", {
      p_business_id: id,
      p_refund_bonus: false,
      p_text_units: 4,
      p_charge_id: chargeId
    });
    expect(releaseErr).toBeNull();

    const { data: rows, error: readErr } = await db
      .from("daily_usage")
      .select("usage_date, sms_sent, sms_text_units")
      .eq("business_id", id);
    if (readErr) throw new Error(readErr.message);
    const byDate = new Map(
      (rows as Array<{ usage_date: string; sms_sent: number; sms_text_units: number }>).map((row) => [
        row.usage_date,
        row
      ])
    );
    expect(Number(byDate.get(writtenDate)?.sms_sent)).toBe(0);
    expect(Number(byDate.get(writtenDate)?.sms_text_units)).toBe(0);
    expect(Number(byDate.get(today)?.sms_sent)).toBe(2);
    expect(Number(byDate.get(today)?.sms_text_units)).toBe(2);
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

  it("settles BA Fitness prior overflow to 2818767 and leaves Amy Laidlaw at 5000000", async () => {
    const windowStart = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    windowStart.setUTCHours(12, 0, 0, 0);
    const prior = new Date(windowStart.getTime() - 30 * 24 * 3600 * 1000);
    const older = new Date(prior.getTime() - 20 * 24 * 3600 * 1000);
    const past = "2020-01-01T00:00:00.000Z";

    async function anchor(name: string): Promise<string> {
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

    const ba = await anchor("Settle BA Fitness replay");
    const { error: baSpendErr } = await db.from("owner_chat_model_spend").insert([
      { business_id: ba, period_start: older.toISOString(), spend_micros: 10_671, turn_count: 1 },
      { business_id: ba, period_start: prior.toISOString(), spend_micros: 22_181_233, turn_count: 1 },
      {
        business_id: ba,
        period_start: windowStart.toISOString(),
        spend_micros: 10_018_535,
        turn_count: 1
      }
    ]);
    if (baSpendErr) throw new Error(baSpendErr.message);
    const firstGrant = `cs_ba_first_${ba}`;
    const secondGrant = `cs_ba_second_${ba}`;
    const { error: baGrantErr } = await db.from("chat_spend_credit_grants").insert([
      {
        business_id: ba,
        stripe_checkout_session_id: firstGrant,
        credit_micros_purchased: 5_000_000,
        credit_micros: 5_000_000,
        purchased_at: new Date(prior.getTime() + 5 * 24 * 3600 * 1000).toISOString(),
        expires_at: past
      },
      {
        business_id: ba,
        stripe_checkout_session_id: secondGrant,
        credit_micros_purchased: 10_000_000,
        credit_micros: 10_000_000,
        purchased_at: new Date(prior.getTime() + 7 * 24 * 3600 * 1000).toISOString(),
        expires_at: past
      }
    ]);
    if (baGrantErr) throw new Error(baGrantErr.message);

    const amy = await anchor("Settle Amy Laidlaw replay");
    const { error: amySpendErr } = await db.from("owner_chat_model_spend").insert([
      { business_id: amy, period_start: older.toISOString(), spend_micros: 6_056_128, turn_count: 1 },
      { business_id: amy, period_start: prior.toISOString(), spend_micros: 9_833_621, turn_count: 1 },
      {
        business_id: amy,
        period_start: windowStart.toISOString(),
        spend_micros: 2_551_018,
        turn_count: 1
      }
    ]);
    if (amySpendErr) throw new Error(amySpendErr.message);
    const amyGrant = `pi_amy_${amy}`;
    const { error: amyGrantErr } = await db.from("chat_spend_credit_grants").insert({
      business_id: amy,
      stripe_checkout_session_id: amyGrant,
      credit_micros_purchased: 5_000_000,
      credit_micros: 5_000_000,
      purchased_at: new Date(prior.getTime() + 2 * 24 * 3600 * 1000).toISOString(),
      expires_at: new Date(Date.now() + 12 * 24 * 3600 * 1000).toISOString()
    });
    if (amyGrantErr) throw new Error(amyGrantErr.message);

    const { error: clearErr } = await db.rpc("clear_additional_pack_expiry");
    if (clearErr) throw new Error(clearErr.message);
    const { error: settleErr } = await db.rpc("settle_chat_prior_overflow");
    if (settleErr) throw new Error(settleErr.message);

    const { data: baRows, error: baReadErr } = await db
      .from("chat_spend_credit_grants")
      .select("stripe_checkout_session_id, credit_micros, expires_at")
      .eq("business_id", ba);
    if (baReadErr) throw new Error(baReadErr.message);
    const baBySession = new Map(
      (
        baRows as Array<{
          stripe_checkout_session_id: string;
          credit_micros: number;
          expires_at: string | null;
        }>
      ).map((row) => [row.stripe_checkout_session_id, row])
    );
    expect(Number(baBySession.get(firstGrant)?.credit_micros)).toBe(0);
    expect(baBySession.get(firstGrant)?.expires_at).toBeNull();
    expect(Number(baBySession.get(secondGrant)?.credit_micros)).toBe(2_818_767);
    expect(baBySession.get(secondGrant)?.expires_at).toBeNull();

    const { data: baActive, error: baActiveErr } = await db.rpc("chat_active_credit_micros", {
      p_business_id: ba
    });
    if (baActiveErr) throw new Error(baActiveErr.message);
    expect(Number(baActive)).toBe(2_818_767);

    const { data: snap, error: snapErr } = await db.rpc("usage_allowance_snapshot", {
      p_business_id: ba,
      p_resource: "chat"
    });
    if (snapErr) throw new Error(snapErr.message);
    const shot = snap as {
      overage_units: number;
      pack_used: number;
      packs: Array<{ remaining: number }>;
    };
    expect(Number(shot.overage_units)).toBe(0);
    expect(Number(shot.pack_used)).toBe(18_535);
    expect(shot.packs.reduce((sum, pack) => sum + Number(pack.remaining), 0)).toBe(2_818_767);

    const { data: amyRow, error: amyReadErr } = await db
      .from("chat_spend_credit_grants")
      .select("credit_micros")
      .eq("stripe_checkout_session_id", amyGrant)
      .single();
    if (amyReadErr) throw new Error(amyReadErr.message);
    expect(Number((amyRow as { credit_micros: number }).credit_micros)).toBe(5_000_000);
    const { data: amyActive, error: amyActiveErr } = await db.rpc("chat_active_credit_micros", {
      p_business_id: amy
    });
    if (amyActiveErr) throw new Error(amyActiveErr.message);
    expect(Number(amyActive)).toBe(5_000_000);

    const { error: againErr } = await db.rpc("settle_chat_prior_overflow");
    if (againErr) throw new Error(againErr.message);
    const { data: baAgain, error: againReadErr } = await db.rpc("chat_active_credit_micros", {
      p_business_id: ba
    });
    if (againReadErr) throw new Error(againReadErr.message);
    expect(Number(baAgain)).toBe(2_818_767);
  });

  it("drops closed-window pack use from the fuse and does not pay that overflow twice", async () => {
    const id = await seedBusiness(db, "Settle closed window");
    const windowStart = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    windowStart.setUTCHours(12, 0, 0, 0);
    const prior = new Date(windowStart.getTime() - 40 * 24 * 3600 * 1000).toISOString();
    const { error: subErr } = await db.from("subscriptions").insert({
      id: randomUUID(),
      business_id: id,
      tier: "standard",
      status: "active",
      stripe_subscription_id: `sub_${randomUUID()}`,
      stripe_current_period_start: windowStart.toISOString()
    });
    if (subErr) throw new Error(subErr.message);

    const sessionId = `cs_${randomUUID()}`;
    const { error: grantErr } = await db.rpc("apply_chat_credit_grant_from_checkout", {
      p_business_id: id,
      p_checkout_session_id: sessionId,
      p_credit_micros: 5_000_000,
      p_expires_at: null
    });
    if (grantErr) throw new Error(grantErr.message);

    const { error: spendErr } = await db.rpc("owner_chat_record_spend", {
      p_business_id: id,
      p_period_start: prior,
      p_cost_micros: 12_000_000,
      p_cap_micros: 15_000_000
    });
    if (spendErr) throw new Error(spendErr.message);

    const { data: active, error: activeErr } = await db.rpc("chat_active_credit_micros", {
      p_business_id: id
    });
    if (activeErr) throw new Error(activeErr.message);
    expect(Number(active)).toBe(3_000_000);

    const { data: stored, error: storedErr } = await db
      .from("chat_spend_credit_grants")
      .select("credit_micros")
      .eq("stripe_checkout_session_id", sessionId)
      .single();
    if (storedErr) throw new Error(storedErr.message);
    expect(Number((stored as { credit_micros: number }).credit_micros)).toBe(5_000_000);

    const { error: settleErr } = await db.rpc("settle_chat_prior_overflow");
    if (settleErr) throw new Error(settleErr.message);
    const { data: after, error: afterErr } = await db
      .from("chat_spend_credit_grants")
      .select("credit_micros")
      .eq("stripe_checkout_session_id", sessionId)
      .single();
    if (afterErr) throw new Error(afterErr.message);
    expect(Number((after as { credit_micros: number }).credit_micros)).toBe(5_000_000);
    const { data: activeAfter, error: activeAfterErr } = await db.rpc("chat_active_credit_micros", {
      p_business_id: id
    });
    if (activeAfterErr) throw new Error(activeAfterErr.message);
    expect(Number(activeAfter)).toBe(3_000_000);
  });
});
