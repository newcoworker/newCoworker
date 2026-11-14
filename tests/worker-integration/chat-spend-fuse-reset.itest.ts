import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { seedBusiness, serviceDb } from "./harness";

/**
 * fuse_tripped_at is the stamp that suppresses a repeat cap-reached alert.
 * A credit pack raises the cap, but the stamp used to stay set, so the next
 * crossing of the raised cap returned fuse_newly_tripped = false and the
 * usage_cap_alerts row for chat_spend kept the owner warning from sending.
 *
 * These assertions hit the real RPCs. A mocked query builder cannot prove
 * the column write or the alert-row delete.
 */

const PERIOD = "2026-10-01T00:00:00.000Z";
const STANDARD_BASE = 10_000_000;
const STARTER_BASE = 5_000_000;

type SpendRow = { spend_micros: number | string; fuse_newly_tripped: boolean };

function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

function firstRow(data: unknown): SpendRow {
  const row = (Array.isArray(data) ? data[0] : data) as SpendRow | null;
  if (!row) throw new Error("owner_chat_record_spend returned no row");
  return row;
}

async function seedActiveSubscription(db: SupabaseClient, businessId: string): Promise<void> {
  const { error } = await db.from("subscriptions").insert({
    id: randomUUID(),
    business_id: businessId,
    tier: "standard",
    status: "active",
    stripe_subscription_id: `sub_${randomUUID()}`,
    stripe_current_period_start: daysFromNow(-10)
  });
  if (error) throw new Error(`seedActiveSubscription: ${error.message}`);
}

async function record(
  db: SupabaseClient,
  businessId: string,
  costMicros: number,
  capMicros: number
): Promise<SpendRow> {
  const { data, error } = await db.rpc("owner_chat_record_spend", {
    p_business_id: businessId,
    p_period_start: PERIOD,
    p_cost_micros: costMicros,
    p_cap_micros: capMicros
  });
  if (error) throw new Error(`owner_chat_record_spend: ${error.message}`);
  return firstRow(data);
}

async function settle(
  db: SupabaseClient,
  businessId: string,
  actualMicros: number,
  capMicros: number
): Promise<SpendRow> {
  const { data, error } = await db.rpc("owner_chat_ai_settle", {
    p_business_id: businessId,
    p_period_start: PERIOD,
    p_call_control_id: `cc_${randomUUID()}`,
    p_actual_micros: actualMicros,
    p_cap_micros: capMicros
  });
  if (error) throw new Error(`owner_chat_ai_settle: ${error.message}`);
  return firstRow(data);
}

async function grantChat(
  db: SupabaseClient,
  businessId: string,
  micros: number,
  sessionId = `cs_${randomUUID()}`
): Promise<{ ok: boolean; duplicate?: boolean }> {
  const { data, error } = await db.rpc("apply_chat_credit_grant_from_checkout", {
    p_business_id: businessId,
    p_checkout_session_id: sessionId,
    p_credit_micros: micros,
    p_expires_at: daysFromNow(30)
  });
  if (error) throw new Error(`apply_chat_credit_grant_from_checkout: ${error.message}`);
  return data as { ok: boolean; duplicate?: boolean };
}

async function fuseAt(db: SupabaseClient, businessId: string): Promise<string | null> {
  const { data, error } = await db
    .from("owner_chat_model_spend")
    .select("fuse_tripped_at")
    .eq("business_id", businessId)
    .eq("period_start", PERIOD)
    .maybeSingle();
  if (error) throw new Error(`fuseAt: ${error.message}`);
  return (data as { fuse_tripped_at: string | null } | null)?.fuse_tripped_at ?? null;
}

async function claimCapAlert(db: SupabaseClient, businessId: string): Promise<void> {
  const { error } = await db.from("usage_cap_alerts").insert({
    business_id: businessId,
    cap_kind: "chat_spend",
    period_key: PERIOD
  });
  if (error) throw new Error(`claimCapAlert: ${error.message}`);
}

async function markCapAlert(db: SupabaseClient, businessId: string): Promise<boolean> {
  const { data, error } = await db.rpc("mark_usage_cap_alert", {
    p_business_id: businessId,
    p_cap_kind: "chat_spend",
    p_period_key: PERIOD
  });
  if (error) throw new Error(`mark_usage_cap_alert: ${error.message}`);
  return data === true;
}

describe("chat spend fuse resets when a pack raises the cap", () => {
  const db = serviceDb();
  let businessId = "";

  beforeAll(async () => {
    businessId = await seedBusiness(db, "Chat spend fuse reset");
    await seedActiveSubscription(db, businessId);
  });

  it("clears the fuse when a pack brings spend under the effective cap, then warns on the next crossing", async () => {
    const tripped = await record(db, businessId, 12_000_000, STANDARD_BASE);
    expect(tripped.fuse_newly_tripped).toBe(true);
    expect(await fuseAt(db, businessId)).not.toBeNull();
    await claimCapAlert(db, businessId);
    expect(await markCapAlert(db, businessId)).toBe(false);

    // $1 on a $10 base leaves the cap at $11. Spend is $12, still over.
    const small = await grantChat(db, businessId, 1_000_000);
    expect(small.ok).toBe(true);
    expect(small.duplicate).toBe(false);
    expect(await fuseAt(db, businessId)).not.toBeNull();
    expect(await markCapAlert(db, businessId)).toBe(false);

    // Another $5 makes the cap $16. Spend $12 is under it.
    const packSession = `cs_${randomUUID()}`;
    const enough = await grantChat(db, businessId, 5_000_000, packSession);
    expect(enough.duplicate).toBe(false);
    expect(await fuseAt(db, businessId)).toBeNull();
    expect(await markCapAlert(db, businessId)).toBe(true);

    const again = await record(db, businessId, 5_000_000, STANDARD_BASE + 6_000_000);
    expect(Number(again.spend_micros)).toBe(17_000_000);
    expect(again.fuse_newly_tripped).toBe(true);
    expect(await fuseAt(db, businessId)).not.toBeNull();
    // The crossing dropped the claim so the owner warning can send.
    expect(await markCapAlert(db, businessId)).toBe(true);

    // A replay of the pack that cleared the fuse must not clear the new one.
    const replay = await grantChat(db, businessId, 5_000_000, packSession);
    expect(replay.duplicate).toBe(true);
    expect(await fuseAt(db, businessId)).not.toBeNull();
  });
});

describe("chat spend fuse follows the effective cap on the meter itself", () => {
  const db = serviceDb();

  async function freshBusiness(): Promise<string> {
    const id = await seedBusiness(db, "Chat spend fuse meter");
    await seedActiveSubscription(db, id);
    return id;
  }

  it("clears a tripped fuse when the next write is under a higher cap, then trips again on the crossing", async () => {
    const businessId = await freshBusiness();
    const tripped = await record(db, businessId, 12_000_000, STANDARD_BASE);
    expect(tripped.fuse_newly_tripped).toBe(true);
    await claimCapAlert(db, businessId);

    const under = await record(db, businessId, 1_000_000, 20_000_000);
    expect(Number(under.spend_micros)).toBe(13_000_000);
    expect(under.fuse_newly_tripped).toBe(false);
    expect(await fuseAt(db, businessId)).toBeNull();
    expect(await markCapAlert(db, businessId)).toBe(true);

    const crossed = await record(db, businessId, 8_000_000, 20_000_000);
    expect(Number(crossed.spend_micros)).toBe(21_000_000);
    expect(crossed.fuse_newly_tripped).toBe(true);
  });

  it("warns when one increment jumps over the raised cap while the old fuse is still set", async () => {
    const businessId = await freshBusiness();
    await record(db, businessId, 12_000_000, STANDARD_BASE);
    await claimCapAlert(db, businessId);

    const jumped = await record(db, businessId, 5_000_000, 15_000_000);
    expect(Number(jumped.spend_micros)).toBe(17_000_000);
    expect(jumped.fuse_newly_tripped).toBe(true);
    expect(await markCapAlert(db, businessId)).toBe(true);
  });

  it("uses the starter base when deciding whether a pack cleared the fuse", async () => {
    const businessId = await freshBusiness();
    const { error } = await db.from("businesses").update({ tier: "starter" }).eq("id", businessId);
    if (error) throw new Error(error.message);

    await record(db, businessId, 6_000_000, STARTER_BASE);
    expect(await fuseAt(db, businessId)).not.toBeNull();

    // The $1 of spend above the $5 base is a prior window (this row is dated
    // October, the subscription window is the current month). The first $1
    // pack pays that overflow and does not raise the current cap, so the
    // fuse stays set.
    await grantChat(db, businessId, 1_000_000);
    expect(await fuseAt(db, businessId)).not.toBeNull();

    // Another $2 leaves $1 after any leftover overflow. Spend $6 is under
    // the $5 base plus that $1.
    await grantChat(db, businessId, 2_000_000);
    expect(await fuseAt(db, businessId)).toBeNull();
  });

  it("clears the fuse on a zero-cost settle once the cap is above spend", async () => {
    const businessId = await freshBusiness();
    await record(db, businessId, 12_000_000, STANDARD_BASE);
    expect(await fuseAt(db, businessId)).not.toBeNull();

    const settled = await settle(db, businessId, 0, 20_000_000);
    expect(settled.fuse_newly_tripped).toBe(false);
    expect(Number(settled.spend_micros)).toBe(12_000_000);
    expect(await fuseAt(db, businessId)).toBeNull();
  });
});
