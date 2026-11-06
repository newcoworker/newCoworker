import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { seedBusiness, serviceDb } from "./harness";

/**
 * Billing-pause freeze against the real stack.
 *
 * The unit tests mock `rpc()`, so they cannot tell whether `inv_` grants are
 * the ones held, whether a purchased pack is left alone, or whether thaw
 * puts the paused duration back. Those predicates live in SQL.
 */

const PAUSED_AT = "2026-10-01T00:00:00.000Z";
const ORIGINAL_EXPIRES = "2026-10-20T00:00:00.000Z";
const ALREADY_EXPIRED = "2026-09-01T00:00:00.000Z";
const RESUMED_AT = "2026-10-11T00:00:00.000Z";
const SHIFTED_EXPIRES = "2026-10-30T00:00:00.000Z";

type GrantRow = {
  expires_at: string;
  pause_held_expires_at: string | null;
  voided_at: string | null;
  stripe_checkout_session_id: string;
};

async function seedActiveSubscription(db: SupabaseClient, businessId: string): Promise<void> {
  const { error } = await db.from("subscriptions").insert({
    id: randomUUID(),
    business_id: businessId,
    tier: "standard",
    status: "active",
    stripe_subscription_id: `sub_${businessId.slice(0, 8)}`,
    stripe_current_period_start: "2026-09-20T00:00:00.000Z"
  });
  if (error) throw new Error(`seedActiveSubscription: ${error.message}`);
}

async function grant(
  db: SupabaseClient,
  table: "voice" | "sms" | "chat",
  businessId: string,
  sessionId: string,
  expiresAt: string
): Promise<void> {
  const rpc =
    table === "voice"
      ? "apply_voice_bonus_grant_from_checkout"
      : table === "sms"
        ? "apply_sms_bonus_grant_from_checkout"
        : "apply_chat_credit_grant_from_checkout";
  const amountKey =
    table === "voice"
      ? "p_seconds_purchased"
      : table === "sms"
        ? "p_texts_purchased"
        : "p_credit_micros";
  const { error } = await db.rpc(rpc, {
    p_business_id: businessId,
    p_checkout_session_id: sessionId,
    [amountKey]: 100,
    p_expires_at: expiresAt
  });
  if (error) throw new Error(`grant ${table}: ${error.message}`);
}

async function rows(db: SupabaseClient, table: string, businessId: string): Promise<GrantRow[]> {
  const { data, error } = await db
    .from(table)
    .select("expires_at, pause_held_expires_at, voided_at, stripe_checkout_session_id")
    .eq("business_id", businessId);
  if (error) throw new Error(`rows ${table}: ${error.message}`);
  return data as GrantRow[];
}

function bySession(list: GrantRow[], sessionId: string): GrantRow {
  const row = list.find((r) => r.stripe_checkout_session_id === sessionId);
  if (!row) throw new Error(`missing grant ${sessionId}`);
  return row;
}

// The API may print the same moment as +00:00 rather than a Z suffix.
function instant(value: string | null): number {
  if (value == null) throw new Error("expected a timestamp");
  return Date.parse(value);
}

describe("billing pause freezes bundled entitlements", () => {
  let db: SupabaseClient;

  beforeAll(() => {
    db = serviceDb();
  });

  it("holds live bundled grants and priority-support coverage, then shifts them on thaw", async () => {
    const businessId = await seedBusiness(db, "Billing pause freeze itest");
    await seedActiveSubscription(db, businessId);

    await grant(db, "voice", businessId, "inv_in_live:voice:min_30", ORIGINAL_EXPIRES);
    await grant(db, "sms", businessId, "inv_in_live:sms:texts_500", ORIGINAL_EXPIRES);
    await grant(db, "chat", businessId, "inv_in_live:chat:usd_5", ORIGINAL_EXPIRES);
    await grant(db, "voice", businessId, "cs_purchased_pack", ORIGINAL_EXPIRES);
    await grant(db, "sms", businessId, "inv_in_old:sms:texts_500", ALREADY_EXPIRED);
    await grant(db, "voice", businessId, "inv_in_void:voice:min_30", ORIGINAL_EXPIRES);
    const { error: voidError } = await db
      .from("voice_bonus_grants")
      .update({ voided_at: PAUSED_AT })
      .eq("stripe_checkout_session_id", "inv_in_void:voice:min_30");
    if (voidError) throw new Error(voidError.message);

    const { error: coverageError } = await db
      .from("businesses")
      .update({ priority_support_until: ORIGINAL_EXPIRES })
      .eq("id", businessId);
    if (coverageError) throw new Error(coverageError.message);
    const { error: psError } = await db.from("priority_support_subscriptions").insert({
      business_id: businessId,
      stripe_subscription_id: `sub_ps_${businessId.slice(0, 8)}`,
      status: "active",
      created_by: "itest"
    });
    if (psError) throw new Error(psError.message);

    // A non-expiring chat grant (one-time purchase, expires_at NULL) must
    // be left alone by freeze AND thaw: there is no clock to freeze, and
    // freezing it would park expires_at at the +100 year hold with a NULL
    // held value thaw could never restore.
    await grant(db, "chat", businessId, "inv_in_live:chat:never_expires", ORIGINAL_EXPIRES);
    const { error: nullExpiryError } = await db
      .from("chat_spend_credit_grants")
      .update({ expires_at: null })
      .eq("stripe_checkout_session_id", "inv_in_live:chat:never_expires");
    if (nullExpiryError) throw new Error(nullExpiryError.message);

    const { error: freezeError } = await db.rpc("freeze_billing_pause_entitlements", {
      p_business_id: businessId,
      p_paused_at: PAUSED_AT
    });
    if (freezeError) throw new Error(freezeError.message);

    const voice = await rows(db, "voice_bonus_grants", businessId);
    const sms = await rows(db, "sms_bonus_grants", businessId);
    const chat = await rows(db, "chat_spend_credit_grants", businessId);

    const neverExpires = bySession(chat, "inv_in_live:chat:never_expires");
    expect(neverExpires.pause_held_expires_at).toBeNull();
    expect(neverExpires.expires_at).toBeNull();

    const heldVoice = bySession(voice, "inv_in_live:voice:min_30");
    expect(instant(heldVoice.pause_held_expires_at)).toBe(instant(ORIGINAL_EXPIRES));
    expect(Date.parse(heldVoice.expires_at)).toBeGreaterThan(Date.parse("2120-01-01T00:00:00.000Z"));

    expect(instant(bySession(sms, "inv_in_live:sms:texts_500").pause_held_expires_at)).toBe(
      instant(ORIGINAL_EXPIRES)
    );
    expect(instant(bySession(chat, "inv_in_live:chat:usd_5").pause_held_expires_at)).toBe(
      instant(ORIGINAL_EXPIRES)
    );

    const purchased = bySession(voice, "cs_purchased_pack");
    expect(purchased.pause_held_expires_at).toBeNull();
    expect(instant(purchased.expires_at)).toBe(instant(ORIGINAL_EXPIRES));

    const expired = bySession(sms, "inv_in_old:sms:texts_500");
    expect(expired.pause_held_expires_at).toBeNull();
    expect(instant(expired.expires_at)).toBe(instant(ALREADY_EXPIRED));

    const voided = bySession(voice, "inv_in_void:voice:min_30");
    expect(voided.pause_held_expires_at).toBeNull();
    expect(instant(voided.expires_at)).toBe(instant(ORIGINAL_EXPIRES));

    const { data: frozenBiz, error: readBizError } = await db
      .from("businesses")
      .select("priority_support_until, priority_support_pause_held_until, priority_support_pause_sentinel")
      .eq("id", businessId)
      .single();
    if (readBizError) throw new Error(readBizError.message);
    expect(instant(frozenBiz.priority_support_pause_held_until)).toBe(instant(ORIGINAL_EXPIRES));
    expect(frozenBiz.priority_support_until).toBe(frozenBiz.priority_support_pause_sentinel);
    expect(Date.parse(frozenBiz.priority_support_until)).toBeGreaterThan(
      Date.parse("2120-01-01T00:00:00.000Z")
    );

    // A second freeze must not move the held original.
    const { error: againError } = await db.rpc("freeze_billing_pause_entitlements", {
      p_business_id: businessId,
      p_paused_at: RESUMED_AT
    });
    if (againError) throw new Error(againError.message);
    const voiceAgain = bySession(await rows(db, "voice_bonus_grants", businessId), "inv_in_live:voice:min_30");
    expect(instant(voiceAgain.pause_held_expires_at)).toBe(instant(ORIGINAL_EXPIRES));

    const { error: thawError } = await db.rpc("thaw_billing_pause_entitlements", {
      p_business_id: businessId,
      p_paused_at: PAUSED_AT,
      p_resumed_at: RESUMED_AT
    });
    if (thawError) throw new Error(thawError.message);

    const thawed = bySession(await rows(db, "voice_bonus_grants", businessId), "inv_in_live:voice:min_30");
    expect(thawed.pause_held_expires_at).toBeNull();
    expect(instant(thawed.expires_at)).toBe(instant(SHIFTED_EXPIRES));
    expect(
      instant(bySession(await rows(db, "sms_bonus_grants", businessId), "inv_in_live:sms:texts_500").expires_at)
    ).toBe(instant(SHIFTED_EXPIRES));
    expect(
      instant(bySession(await rows(db, "chat_spend_credit_grants", businessId), "inv_in_live:chat:usd_5").expires_at)
    ).toBe(instant(SHIFTED_EXPIRES));
    // The non-expiring chat grant survives thaw untouched too.
    expect(
      bySession(await rows(db, "chat_spend_credit_grants", businessId), "inv_in_live:chat:never_expires")
        .expires_at
    ).toBeNull();

    const purchasedAfter = bySession(await rows(db, "voice_bonus_grants", businessId), "cs_purchased_pack");
    expect(instant(purchasedAfter.expires_at)).toBe(instant(ORIGINAL_EXPIRES));

    const { data: thawedBiz, error: thawedBizError } = await db
      .from("businesses")
      .select("priority_support_until, priority_support_pause_held_until, priority_support_pause_sentinel")
      .eq("id", businessId)
      .single();
    if (thawedBizError) throw new Error(thawedBizError.message);
    expect(instant(thawedBiz.priority_support_until)).toBe(instant(SHIFTED_EXPIRES));
    expect(thawedBiz.priority_support_pause_held_until).toBeNull();
    expect(thawedBiz.priority_support_pause_sentinel).toBeNull();

    // Thaw again is a no-op.
    const { error: thawAgainError } = await db.rpc("thaw_billing_pause_entitlements", {
      p_business_id: businessId,
      p_paused_at: PAUSED_AT,
      p_resumed_at: "2026-12-01T00:00:00.000Z"
    });
    if (thawAgainError) throw new Error(thawAgainError.message);
    expect(
      instant(bySession(await rows(db, "voice_bonus_grants", businessId), "inv_in_live:voice:min_30").expires_at)
    ).toBe(instant(SHIFTED_EXPIRES));
  });

  it("does not freeze a white-glove coverage window that has no add-on subscription", async () => {
    const businessId = await seedBusiness(db, "Billing pause freeze itest (white glove)");
    const { error } = await db
      .from("businesses")
      .update({ priority_support_until: ORIGINAL_EXPIRES })
      .eq("id", businessId);
    if (error) throw new Error(error.message);

    const { error: freezeError } = await db.rpc("freeze_billing_pause_entitlements", {
      p_business_id: businessId,
      p_paused_at: PAUSED_AT
    });
    if (freezeError) throw new Error(freezeError.message);

    const { data, error: readError } = await db
      .from("businesses")
      .select("priority_support_until, priority_support_pause_held_until")
      .eq("id", businessId)
      .single();
    if (readError) throw new Error(readError.message);
    expect(instant(data.priority_support_until)).toBe(instant(ORIGINAL_EXPIRES));
    expect(data.priority_support_pause_held_until).toBeNull();
  });

  it("keeps an admin comp that replaced the coverage hold", async () => {
    const businessId = await seedBusiness(db, "Billing pause freeze itest (comp)");
    const { error: coverageError } = await db
      .from("businesses")
      .update({ priority_support_until: ORIGINAL_EXPIRES })
      .eq("id", businessId);
    if (coverageError) throw new Error(coverageError.message);
    const { error: psError } = await db.from("priority_support_subscriptions").insert({
      business_id: businessId,
      stripe_subscription_id: `sub_ps_comp_${businessId.slice(0, 8)}`,
      status: "active",
      created_by: "itest"
    });
    if (psError) throw new Error(psError.message);

    const { error: freezeError } = await db.rpc("freeze_billing_pause_entitlements", {
      p_business_id: businessId,
      p_paused_at: PAUSED_AT
    });
    if (freezeError) throw new Error(freezeError.message);

    const compUntil = "2026-12-15T00:00:00.000Z";
    const { error: compError } = await db
      .from("businesses")
      .update({ priority_support_until: compUntil })
      .eq("id", businessId);
    if (compError) throw new Error(compError.message);

    const { error: thawError } = await db.rpc("thaw_billing_pause_entitlements", {
      p_business_id: businessId,
      p_paused_at: PAUSED_AT,
      p_resumed_at: RESUMED_AT
    });
    if (thawError) throw new Error(thawError.message);

    const { data, error: readError } = await db
      .from("businesses")
      .select("priority_support_until, priority_support_pause_held_until, priority_support_pause_sentinel")
      .eq("id", businessId)
      .single();
    if (readError) throw new Error(readError.message);
    expect(instant(data.priority_support_until)).toBe(instant(compUntil));
    expect(data.priority_support_pause_held_until).toBeNull();
    expect(data.priority_support_pause_sentinel).toBeNull();
  });

  it("no-ops when the business id is null", async () => {
    const { error: freezeError } = await db.rpc("freeze_billing_pause_entitlements", {
      p_business_id: null,
      p_paused_at: PAUSED_AT
    });
    expect(freezeError).toBeNull();
    const { error: thawError } = await db.rpc("thaw_billing_pause_entitlements", {
      p_business_id: null,
      p_paused_at: PAUSED_AT,
      p_resumed_at: RESUMED_AT
    });
    expect(thawError).toBeNull();
  });
});
