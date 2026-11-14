import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { seedBusiness, serviceDb, withTransientRetry } from "./harness";

/**
 * Usage-pack grants against the REAL stack: every migration, the real
 * `apply_*_grant_from_checkout` RPCs, the real balance readers, and the real
 * consume path.
 *
 * Why this exists: nothing in the repo executed a single line of the grant
 * PL/pgSQL before this file. `tests/stripe-webhook-route.test.ts` mocks the
 * Supabase client so `rpc()` is a `vi.fn()` that answers `{ok: true}`, which
 * proves the route passes the right arguments and nothing about what the
 * database then does with them. Idempotency lives in a UNIQUE constraint, the
 * entitlement check lives in a subquery, and the spillover lives in an
 * `order by purchased_at ... for update`; none of those can be asserted against
 * a mock.
 *
 * Additional packs do not expire. The grant RPCs ignore p_expires_at and
 * store null. A null date still counts. A date that is already in the past
 * is still hidden by the readers, which is what the backfill clears.
 */

const ACTIVE_SUB = "sub_itest_active";

/** Any value above the largest non-enterprise monthly SMS cap. */
const PLAN_CAP_BLOWOUT_TEXTS = 50_000;

type GrantResult = { ok: boolean; reason?: string; grant_id?: string; duplicate?: boolean };

function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

async function seedActiveSubscription(
  db: SupabaseClient,
  businessId: string,
  over: Record<string, unknown> = {}
): Promise<void> {
  const { error } = await db.from("subscriptions").insert({
    id: randomUUID(),
    business_id: businessId,
    tier: "standard",
    status: "active",
    stripe_subscription_id: ACTIVE_SUB,
    stripe_current_period_start: daysFromNow(-10),
    ...over
  });
  if (error) throw new Error(`seedActiveSubscription: ${error.message}`);
}

async function grantVoice(
  db: SupabaseClient,
  businessId: string,
  sessionId: string,
  seconds: number,
  expiresAt = daysFromNow(30)
): Promise<GrantResult> {
  const { data, error } = await db.rpc("apply_voice_bonus_grant_from_checkout", {
    p_business_id: businessId,
    p_checkout_session_id: sessionId,
    p_seconds_purchased: seconds,
    p_expires_at: expiresAt
  });
  if (error) throw new Error(`grantVoice: ${error.message}`);
  return data as GrantResult;
}

async function grantSms(
  db: SupabaseClient,
  businessId: string,
  sessionId: string,
  texts: number,
  expiresAt = daysFromNow(30)
): Promise<GrantResult> {
  const { data, error } = await db.rpc("apply_sms_bonus_grant_from_checkout", {
    p_business_id: businessId,
    p_checkout_session_id: sessionId,
    p_texts_purchased: texts,
    p_expires_at: expiresAt
  });
  if (error) throw new Error(`grantSms: ${error.message}`);
  return data as GrantResult;
}

async function grantChat(
  db: SupabaseClient,
  businessId: string,
  sessionId: string,
  micros: number,
  expiresAt = daysFromNow(30)
): Promise<GrantResult> {
  const { data, error } = await db.rpc("apply_chat_credit_grant_from_checkout", {
    p_business_id: businessId,
    p_checkout_session_id: sessionId,
    p_credit_micros: micros,
    p_expires_at: expiresAt
  });
  if (error) throw new Error(`grantChat: ${error.message}`);
  return data as GrantResult;
}

async function voiceBonusAvailable(db: SupabaseClient, businessId: string): Promise<number> {
  const { data } = await withTransientRetry("voiceBonusAvailable", () =>
    db
      .from("voice_bonus_grants")
      .select("seconds_remaining, expires_at, voided_at")
      .eq("business_id", businessId)
  );
  const now = Date.now();
  return (data as Array<{ seconds_remaining: number; expires_at: string | null; voided_at: string | null }>)
    .filter(
      (g) =>
        g.voided_at === null &&
        (g.expires_at == null || Date.parse(g.expires_at) > now)
    )
    .reduce((sum, g) => sum + g.seconds_remaining, 0);
}

async function smsBonusRemaining(db: SupabaseClient, businessId: string): Promise<number> {
  const { data } = await withTransientRetry("smsBonusRemaining", () =>
    db.rpc("sms_bonus_texts_remaining", { p_business_id: businessId })
  );
  return Number(data);
}

async function chatCreditMicros(db: SupabaseClient, businessId: string): Promise<number> {
  const { data } = await withTransientRetry("chatCreditMicros", () =>
    db.rpc("chat_active_credit_micros", { p_business_id: businessId })
  );
  return Number(data);
}

async function countGrants(
  db: SupabaseClient,
  table: string,
  businessId: string
): Promise<number> {
  const { count } = await withTransientRetry(`countGrants(${table})`, () =>
    db.from(table).select("id", { count: "exact", head: true }).eq("business_id", businessId)
  );
  return count ?? 0;
}

describe("usage-pack grant RPCs against real Postgres", () => {
  const db = serviceDb();
  let businessId = "";

  beforeAll(async () => {
    businessId = await seedBusiness(db, "Usage pack grants itest");
    await seedActiveSubscription(db, businessId);
  });

  describe("a grant lands and every balance reader sees it", () => {
    it("credits voice seconds", async () => {
      const res = await grantVoice(db, businessId, `cs_${randomUUID()}`, 1_800);
      expect(res.ok).toBe(true);
      expect(res.duplicate).toBe(false);
      expect(await voiceBonusAvailable(db, businessId)).toBe(1_800);
    });

    it("credits SMS texts through sms_bonus_texts_remaining", async () => {
      const before = await smsBonusRemaining(db, businessId);
      const res = await grantSms(db, businessId, `cs_${randomUUID()}`, 500);
      expect(res.ok).toBe(true);
      expect(await smsBonusRemaining(db, businessId)).toBe(before + 500);
    });

    it("credits chat credit through chat_active_credit_micros", async () => {
      const before = await chatCreditMicros(db, businessId);
      const res = await grantChat(db, businessId, `cs_${randomUUID()}`, 5_000_000);
      expect(res.ok).toBe(true);
      expect(await chatCreditMicros(db, businessId)).toBe(before + 5_000_000);
    });
  });

  describe("idempotency is the UNIQUE constraint, not a hope", () => {
    it("replays a voice session id without granting twice", async () => {
      const sessionId = `cs_${randomUUID()}`;
      const before = await voiceBonusAvailable(db, businessId);
      const rowsBefore = await countGrants(db, "voice_bonus_grants", businessId);

      const first = await grantVoice(db, businessId, sessionId, 600);
      const second = await grantVoice(db, businessId, sessionId, 600);

      expect(first.duplicate).toBe(false);
      expect(second.duplicate).toBe(true);
      // Same grant row comes back, so a replay is observably a no-op.
      expect(second.grant_id).toBe(first.grant_id);
      expect(await voiceBonusAvailable(db, businessId)).toBe(before + 600);
      expect(await countGrants(db, "voice_bonus_grants", businessId)).toBe(rowsBefore + 1);
    });

    it("replays an SMS session id without granting twice", async () => {
      const sessionId = `cs_${randomUUID()}`;
      const before = await smsBonusRemaining(db, businessId);
      await grantSms(db, businessId, sessionId, 500);
      const second = await grantSms(db, businessId, sessionId, 500);
      expect(second.duplicate).toBe(true);
      expect(await smsBonusRemaining(db, businessId)).toBe(before + 500);
    });

    it("replays a chat session id without granting twice", async () => {
      const sessionId = `cs_${randomUUID()}`;
      const before = await chatCreditMicros(db, businessId);
      await grantChat(db, businessId, sessionId, 10_000_000);
      const second = await grantChat(db, businessId, sessionId, 10_000_000);
      expect(second.duplicate).toBe(true);
      expect(await chatCreditMicros(db, businessId)).toBe(before + 10_000_000);
    });

    it("ignores a replay that changes the amount", async () => {
      // A retried webhook with a mutated payload must not top up the grant.
      const sessionId = `cs_${randomUUID()}`;
      const before = await smsBonusRemaining(db, businessId);
      await grantSms(db, businessId, sessionId, 500);
      const inflated = await grantSms(db, businessId, sessionId, 10_000);
      expect(inflated.duplicate).toBe(true);
      expect(await smsBonusRemaining(db, businessId)).toBe(before + 500);
    });

    it("trims the session id, so whitespace cannot mint a second grant", async () => {
      const sessionId = `cs_${randomUUID()}`;
      const before = await chatCreditMicros(db, businessId);
      await grantChat(db, businessId, sessionId, 5_000_000);
      const padded = await grantChat(db, businessId, `  ${sessionId}  `, 5_000_000);
      expect(padded.duplicate).toBe(true);
      expect(await chatCreditMicros(db, businessId)).toBe(before + 5_000_000);
    });
  });

  describe("input guards", () => {
    it("refuses a blank session id", async () => {
      expect((await grantVoice(db, businessId, "   ", 600)).reason).toBe("missing_session_id");
      expect((await grantSms(db, businessId, "", 500)).reason).toBe("missing_session_id");
      expect((await grantChat(db, businessId, "", 5_000_000)).reason).toBe("missing_session_id");
    });

    it("refuses a non-positive amount", async () => {
      expect((await grantVoice(db, businessId, `cs_${randomUUID()}`, 0)).reason).toBe(
        "invalid_seconds"
      );
      expect((await grantSms(db, businessId, `cs_${randomUUID()}`, -5)).reason).toBe(
        "invalid_texts"
      );
      expect((await grantChat(db, businessId, `cs_${randomUUID()}`, 0)).reason).toBe(
        "invalid_credit"
      );
    });
  });

  describe("entitlement is re-checked in the database, not only in the route", () => {
    it("refuses every family when the subscription is not active", async () => {
      const lapsed = await seedBusiness(db, "Usage pack grants itest (lapsed)");
      await seedActiveSubscription(db, lapsed, { status: "canceled" });

      expect((await grantVoice(db, lapsed, `cs_${randomUUID()}`, 600)).reason).toBe(
        "no_active_subscription"
      );
      expect((await grantSms(db, lapsed, `cs_${randomUUID()}`, 500)).reason).toBe(
        "no_active_subscription"
      );
      expect((await grantChat(db, lapsed, `cs_${randomUUID()}`, 5_000_000)).reason).toBe(
        "no_active_subscription"
      );
      expect(await countGrants(db, "sms_bonus_grants", lapsed)).toBe(0);
    });

    it("refuses when the subscription is active but has no Stripe id", async () => {
      // A row stuck mid-signup: locally active, never linked to Stripe.
      const unlinked = await seedBusiness(db, "Usage pack grants itest (unlinked)");
      await seedActiveSubscription(db, unlinked, { stripe_subscription_id: null });
      expect((await grantSms(db, unlinked, `cs_${randomUUID()}`, 500)).reason).toBe(
        "no_active_subscription"
      );
    });
  });

  describe("additional packs do not expire", () => {
    it("stores null and still counts a pack when the expiry argument is already past", async () => {
      const expired = await seedBusiness(db, "Usage pack grants itest (expired)");
      await seedActiveSubscription(db, expired);

      const voiceSession = `cs_${randomUUID()}`;
      const smsSession = `cs_${randomUUID()}`;
      const chatSession = `cs_${randomUUID()}`;
      await grantVoice(db, expired, voiceSession, 1_200, daysFromNow(-1));
      await grantSms(db, expired, smsSession, 500, daysFromNow(-1));
      await grantChat(db, expired, chatSession, 5_000_000, daysFromNow(-1));

      expect(await countGrants(db, "sms_bonus_grants", expired)).toBe(1);
      expect(await voiceBonusAvailable(db, expired)).toBe(1_200);
      expect(await smsBonusRemaining(db, expired)).toBe(500);
      expect(await chatCreditMicros(db, expired)).toBe(5_000_000);

      const { data: smsRow, error } = await db
        .from("sms_bonus_grants")
        .select("expires_at")
        .eq("stripe_checkout_session_id", smsSession)
        .single();
      if (error) throw new Error(error.message);
      expect((smsRow as { expires_at: string | null }).expires_at).toBeNull();
    });
  });

  describe("clawback", () => {
    it("fully voids each family and drops it out of the balance", async () => {
      const clawed = await seedBusiness(db, "Usage pack grants itest (clawback)");
      await seedActiveSubscription(db, clawed);

      const voiceSession = `cs_${randomUUID()}`;
      const smsSession = `cs_${randomUUID()}`;
      const chatSession = `cs_${randomUUID()}`;
      await grantVoice(db, clawed, voiceSession, 1_800);
      await grantSms(db, clawed, smsSession, 500);
      await grantChat(db, clawed, chatSession, 5_000_000);

      await db.rpc("void_voice_bonus_grant_by_checkout_session", {
        p_checkout_session_id: voiceSession,
        p_reason: "refund"
      });
      await db.rpc("void_sms_bonus_grant_by_checkout_session", {
        p_checkout_session_id: smsSession,
        p_reason: "refund"
      });
      await db.rpc("void_chat_credit_grant_by_checkout_session", {
        p_checkout_session_id: chatSession,
        p_reason: "refund"
      });

      expect(await voiceBonusAvailable(db, clawed)).toBe(0);
      expect(await smsBonusRemaining(db, clawed)).toBe(0);
      expect(await chatCreditMicros(db, clawed)).toBe(0);
    });

    it("reduces proportionally on a partial refund", async () => {
      const partial = await seedBusiness(db, "Usage pack grants itest (partial)");
      await seedActiveSubscription(db, partial);
      const smsSession = `cs_${randomUUID()}`;
      await grantSms(db, partial, smsSession, 500);

      await db.rpc("void_sms_bonus_grant_by_checkout_session", {
        p_checkout_session_id: smsSession,
        p_reason: "refund",
        p_clawback_texts: 200
      });

      expect(await smsBonusRemaining(db, partial)).toBe(300);
    });

    it("claws a repeated partial mark once on every grant family", async () => {
      // Admin double submit and a redelivered charge.refunded both present
      // the same cumulative amount. The grant-row watermark must make the
      // second call a no-op, or the balance is deducted twice.
      const replay = await seedBusiness(db, "Usage pack grants itest (watermark replay)");
      await seedActiveSubscription(db, replay);
      const voiceSession = `cs_${randomUUID()}`;
      const smsSession = `cs_${randomUUID()}`;
      const chatSession = `cs_${randomUUID()}`;
      await grantVoice(db, replay, voiceSession, 1000);
      await grantSms(db, replay, smsSession, 1000);
      await grantChat(db, replay, chatSession, 1000);

      const voiceArgs = {
        p_checkout_session_id: voiceSession,
        p_reason: "refund",
        p_clawback_seconds: 400
      };
      const smsArgs = {
        p_checkout_session_id: smsSession,
        p_reason: "admin",
        p_clawback_texts: 400
      };
      const chatArgs = {
        p_checkout_session_id: chatSession,
        p_reason: "refund",
        p_clawback_micros: 400
      };

      const firstVoice = await db.rpc("void_voice_bonus_grant_by_checkout_session", voiceArgs);
      const firstSms = await db.rpc("void_sms_bonus_grant_by_checkout_session", smsArgs);
      const firstChat = await db.rpc("void_chat_credit_grant_by_checkout_session", chatArgs);
      if (firstVoice.error) throw new Error(firstVoice.error.message);
      if (firstSms.error) throw new Error(firstSms.error.message);
      if (firstChat.error) throw new Error(firstChat.error.message);

      const secondVoice = await db.rpc("void_voice_bonus_grant_by_checkout_session", voiceArgs);
      const secondSms = await db.rpc("void_sms_bonus_grant_by_checkout_session", smsArgs);
      const secondChat = await db.rpc("void_chat_credit_grant_by_checkout_session", chatArgs);
      if (secondVoice.error) throw new Error(secondVoice.error.message);
      if (secondSms.error) throw new Error(secondSms.error.message);
      if (secondChat.error) throw new Error(secondChat.error.message);

      expect(firstVoice.data).toMatchObject({
        ok: true,
        already_applied: false,
        seconds_clawed_back: 400,
        clawback_watermark: 400
      });
      expect(secondVoice.data).toMatchObject({
        ok: true,
        already_applied: true,
        seconds_clawed_back: 0,
        clawback_watermark: 400
      });
      expect(secondSms.data).toMatchObject({
        ok: true,
        already_applied: true,
        texts_clawed_back: 0,
        clawback_watermark: 400
      });
      expect(secondChat.data).toMatchObject({
        ok: true,
        already_applied: true,
        credit_micros_clawed_back: 0,
        clawback_watermark: 400
      });

      expect(await voiceBonusAvailable(db, replay)).toBe(600);
      expect(await smsBonusRemaining(db, replay)).toBe(600);
      expect(await chatCreditMicros(db, replay)).toBe(600);

      const { data: smsRow, error: smsReadErr } = await db
        .from("sms_bonus_grants")
        .select("texts_remaining, clawback_texts_watermark, voided_at")
        .eq("stripe_checkout_session_id", smsSession)
        .single();
      if (smsReadErr) throw new Error(smsReadErr.message);
      expect(smsRow).toMatchObject({
        texts_remaining: 600,
        clawback_texts_watermark: 400,
        voided_at: null
      });
    });

    it("applies only the increase when a later refund raises the cumulative mark", async () => {
      // Stripe amount_refunded is a running total. 50% then 70% must leave
      // 30% of the pack, not void it by subtracting 70% from the already
      // reduced balance.
      const running = await seedBusiness(db, "Usage pack grants itest (watermark running total)");
      await seedActiveSubscription(db, running);
      const voiceSession = `cs_${randomUUID()}`;
      const smsSession = `cs_${randomUUID()}`;
      const chatSession = `cs_${randomUUID()}`;
      await grantVoice(db, running, voiceSession, 1000);
      await grantSms(db, running, smsSession, 1000);
      await grantChat(db, running, chatSession, 1000);

      const half = await db.rpc("void_sms_bonus_grant_by_checkout_session", {
        p_checkout_session_id: smsSession,
        p_reason: "refund",
        p_clawback_texts: 500
      });
      if (half.error) throw new Error(half.error.message);
      expect(half.data).toMatchObject({ texts_clawed_back: 500, clawback_watermark: 500 });

      const seventy = await db.rpc("void_sms_bonus_grant_by_checkout_session", {
        p_checkout_session_id: smsSession,
        p_reason: "refund",
        p_clawback_texts: 700
      });
      if (seventy.error) throw new Error(seventy.error.message);
      expect(seventy.data).toMatchObject({
        already_applied: false,
        texts_clawed_back: 200,
        texts_remaining_after: 300,
        clawback_watermark: 700,
        partial: true
      });

      // Redelivery of the 70% event, and a lower mark, must not move it.
      const replay = await db.rpc("void_sms_bonus_grant_by_checkout_session", {
        p_checkout_session_id: smsSession,
        p_reason: "refund",
        p_clawback_texts: 700
      });
      const lower = await db.rpc("void_sms_bonus_grant_by_checkout_session", {
        p_checkout_session_id: smsSession,
        p_reason: "refund",
        p_clawback_texts: 100
      });
      if (replay.error) throw new Error(replay.error.message);
      if (lower.error) throw new Error(lower.error.message);
      expect(replay.data).toMatchObject({ already_applied: true, texts_clawed_back: 0 });
      expect(lower.data).toMatchObject({ already_applied: true, clawback_watermark: 700 });
      expect(await smsBonusRemaining(db, running)).toBe(300);

      // Same running total on voice and chat, so a copy-paste miss in either
      // function fails here rather than only on SMS.
      for (const call of [
        {
          rpc: "void_voice_bonus_grant_by_checkout_session",
          session: voiceSession,
          param: "p_clawback_seconds"
        },
        {
          rpc: "void_chat_credit_grant_by_checkout_session",
          session: chatSession,
          param: "p_clawback_micros"
        }
      ]) {
        const first = await db.rpc(call.rpc, {
          p_checkout_session_id: call.session,
          p_reason: "refund",
          [call.param]: 500
        });
        const second = await db.rpc(call.rpc, {
          p_checkout_session_id: call.session,
          p_reason: "refund",
          [call.param]: 700
        });
        if (first.error) throw new Error(first.error.message);
        if (second.error) throw new Error(`${call.rpc}: ${second.error.message}`);
        expect(second.data).toMatchObject({
          already_applied: false,
          clawback_watermark: 700
        });
      }
      expect(await voiceBonusAvailable(db, running)).toBe(300);
      expect(await chatCreditMicros(db, running)).toBe(300);
    });

    it("keeps a zero clawback from freezing the watermark", async () => {
      const zero = await seedBusiness(db, "Usage pack grants itest (watermark zero)");
      await seedActiveSubscription(db, zero);
      const smsSession = `cs_${randomUUID()}`;
      await grantSms(db, zero, smsSession, 1000);

      const noop = await db.rpc("void_sms_bonus_grant_by_checkout_session", {
        p_checkout_session_id: smsSession,
        p_reason: "refund",
        p_clawback_texts: 0
      });
      if (noop.error) throw new Error(noop.error.message);
      expect(noop.data).toMatchObject({ no_op: true, clawback_watermark: 0 });

      const later = await db.rpc("void_sms_bonus_grant_by_checkout_session", {
        p_checkout_session_id: smsSession,
        p_reason: "refund",
        p_clawback_texts: 250
      });
      if (later.error) throw new Error(later.error.message);
      expect(later.data).toMatchObject({ texts_clawed_back: 250, clawback_watermark: 250 });
      expect(await smsBonusRemaining(db, zero)).toBe(750);
    });

    it("still full-voids after a partial, and a second full void claws nothing", async () => {
      const drained = await seedBusiness(db, "Usage pack grants itest (watermark full void)");
      await seedActiveSubscription(db, drained);
      const smsSession = `cs_${randomUUID()}`;
      await grantSms(db, drained, smsSession, 1000);

      await db.rpc("void_sms_bonus_grant_by_checkout_session", {
        p_checkout_session_id: smsSession,
        p_reason: "refund",
        p_clawback_texts: 250
      });
      const full = await db.rpc("void_sms_bonus_grant_by_checkout_session", {
        p_checkout_session_id: smsSession,
        p_reason: "refund",
        p_clawback_texts: null
      });
      if (full.error) throw new Error(full.error.message);
      expect(full.data).toMatchObject({
        already_voided: false,
        partial: false,
        texts_remaining_after: 0
      });
      expect(await smsBonusRemaining(db, drained)).toBe(0);

      const again = await db.rpc("void_sms_bonus_grant_by_checkout_session", {
        p_checkout_session_id: smsSession,
        p_reason: "refund",
        p_clawback_texts: null
      });
      if (again.error) throw new Error(again.error.message);
      expect(again.data).toMatchObject({ ok: true, already_voided: true });
      expect(await smsBonusRemaining(db, drained)).toBe(0);
    });

    it("claws only the unpaid remainder after the tenant has used part of the pack", async () => {
      // 1000 purchased, 100 used, then a 50% refund followed by 70%.
      // Unrefunded share is 300, minus the 100 already used, so 200 remain.
      // Subtracting the running total from the live balance would void it.
      const used = await seedBusiness(db, "Usage pack grants itest (watermark after use)");
      await seedActiveSubscription(db, used);
      const smsSession = `cs_${randomUUID()}`;
      await grantSms(db, used, smsSession, 1000);
      const { error: useErr } = await db
        .from("sms_bonus_grants")
        .update({ texts_remaining: 900 })
        .eq("stripe_checkout_session_id", smsSession);
      if (useErr) throw new Error(useErr.message);

      const half = await db.rpc("void_sms_bonus_grant_by_checkout_session", {
        p_checkout_session_id: smsSession,
        p_reason: "refund",
        p_clawback_texts: 500
      });
      const seventy = await db.rpc("void_sms_bonus_grant_by_checkout_session", {
        p_checkout_session_id: smsSession,
        p_reason: "refund",
        p_clawback_texts: 700
      });
      if (half.error) throw new Error(half.error.message);
      if (seventy.error) throw new Error(seventy.error.message);
      expect(half.data).toMatchObject({ texts_clawed_back: 500, texts_remaining_after: 400 });
      expect(seventy.data).toMatchObject({ texts_clawed_back: 200, texts_remaining_after: 200 });
      expect(await smsBonusRemaining(db, used)).toBe(200);
    });
  });

  describe("SMS bonus is really consumed once the plan cap is gone", () => {
    let spillover = "";

    beforeAll(async () => {
      spillover = await seedBusiness(db, "Usage pack grants itest (sms spillover)");
      await seedActiveSubscription(db, spillover);
      // Blow past any non-enterprise monthly cap so the very next reserve has
      // to spill into the purchased balance.
      const { error } = await db.from("daily_usage").insert({
        business_id: spillover,
        usage_date: utcToday(),
        sms_sent: PLAN_CAP_BLOWOUT_TEXTS,
        sms_text_units: PLAN_CAP_BLOWOUT_TEXTS
      });
      if (error) throw new Error(`seed daily_usage: ${error.message}`);
    });

    it("refuses the send when the cap is gone and no pack is held", async () => {
      const { data, error } = await db.rpc("try_reserve_sms_outbound_slot", {
        p_business_id: spillover
      });
      if (error) throw new Error(`reserve: ${error.message}`);
      expect(data).toMatchObject({ ok: false, reason: "monthly_sms_limit" });
    });

    it("spills into the pack and decrements it", async () => {
      await grantSms(db, spillover, `cs_${randomUUID()}`, 500);
      expect(await smsBonusRemaining(db, spillover)).toBe(500);

      const { data, error } = await db.rpc("try_reserve_sms_outbound_slot", {
        p_business_id: spillover
      });
      if (error) throw new Error(`reserve: ${error.message}`);
      expect(data).toMatchObject({ ok: true, source: "bonus" });
      expect(await smsBonusRemaining(db, spillover)).toBe(499);
    });

    it("refunds the text when the send fails", async () => {
      const { error } = await db.rpc("release_sms_outbound_slot", {
        p_business_id: spillover,
        p_refund_bonus: true
      });
      if (error) throw new Error(`release: ${error.message}`);
      expect(await smsBonusRemaining(db, spillover)).toBe(500);
    });

    it("never refunds past the purchased amount", async () => {
      // Double-release on an already-full grant must not mint a text.
      const { error } = await db.rpc("release_sms_outbound_slot", {
        p_business_id: spillover,
        p_refund_bonus: true
      });
      if (error) throw new Error(`release: ${error.message}`);
      expect(await smsBonusRemaining(db, spillover)).toBe(500);
    });

    it("drains the oldest purchase first", async () => {
      const fifo = await seedBusiness(db, "Usage pack grants itest (sms fifo)");
      await seedActiveSubscription(db, fifo);
      const { error } = await db.from("daily_usage").insert({
        business_id: fifo,
        usage_date: utcToday(),
        sms_sent: PLAN_CAP_BLOWOUT_TEXTS,
        sms_text_units: PLAN_CAP_BLOWOUT_TEXTS
      });
      if (error) throw new Error(`seed daily_usage: ${error.message}`);

      const soonSession = `cs_${randomUUID()}`;
      const laterSession = `cs_${randomUUID()}`;
      await grantSms(db, fifo, laterSession, 10, daysFromNow(60));
      await grantSms(db, fifo, soonSession, 10, daysFromNow(5));

      const { error: reserveErr } = await db.rpc("try_reserve_sms_outbound_slot", {
        p_business_id: fifo
      });
      if (reserveErr) throw new Error(`reserve: ${reserveErr.message}`);

      const { data: rows } = await db
        .from("sms_bonus_grants")
        .select("stripe_checkout_session_id, texts_remaining")
        .eq("business_id", fifo);
      const bySession = new Map(
        (rows as Array<{ stripe_checkout_session_id: string; texts_remaining: number }>).map((r) => [
          r.stripe_checkout_session_id,
          r.texts_remaining
        ])
      );
      // laterSession was purchased first, so it pays. The sooner date is
      // not stored and does not change the order.
      expect(bySession.get(soonSession)).toBe(10);
      expect(bySession.get(laterSession)).toBe(9);
    });
  });

  describe("voice bonus is really consumed after the included pool", () => {
    it("reserves from the pack and debits it at settlement", async () => {
      const voiceBiz = await seedBusiness(db, "Usage pack grants itest (voice consume)");
      const periodStart = daysFromNow(-10);
      await seedActiveSubscription(db, voiceBiz, { stripe_current_period_start: periodStart });
      await grantVoice(db, voiceBiz, `cs_${randomUUID()}`, 600);

      const callControlId = `itest:cc:${randomUUID()}`;
      // tier_cap_seconds 0 means the included pool is already gone, so the
      // whole grant has to come out of the purchased pack.
      const { data: reserved, error: reserveErr } = await db.rpc("voice_reserve_for_call", {
        p_business_id: voiceBiz,
        p_call_control_id: callControlId,
        p_tier: "standard",
        p_max_concurrent: 3,
        p_stripe_period_start: periodStart,
        p_tier_cap_seconds: 0
      });
      if (reserveErr) throw new Error(`reserve: ${reserveErr.message}`);
      expect(reserved).toMatchObject({ ok: true });

      const { data: reservation } = await db
        .from("voice_reservations")
        .select("reserved_included_seconds, reserved_bonus_seconds")
        .eq("call_control_id", callControlId)
        .single();
      const held = reservation as {
        reserved_included_seconds: number;
        reserved_bonus_seconds: number;
      };
      expect(held.reserved_included_seconds).toBe(0);
      expect(held.reserved_bonus_seconds).toBeGreaterThan(0);

      // A 2 minute call: per-minute rounding settles it at 120 seconds.
      const startedAt = new Date(Date.now() - 60 * 60 * 1000);
      const endedAt = new Date(startedAt.getTime() + 120 * 1000);
      {
        const { error } = await db
          .from("voice_reservations")
          .update({
            state: "active",
            answer_issued_at: startedAt.toISOString(),
            ws_connected_at: startedAt.toISOString()
          })
          .eq("call_control_id", callControlId);
        if (error) throw new Error(`activate reservation: ${error.message}`);
      }

      const { data: transcript, error: transcriptErr } = await db
        .from("voice_call_transcripts")
        .insert({
          business_id: voiceBiz,
          call_control_id: callControlId,
          caller_e164: "+14165550188",
          model: "gemini-3.1-flash-live-preview",
          status: "completed",
          direction: "inbound",
          started_at: startedAt.toISOString(),
          ended_at: endedAt.toISOString()
        })
        .select("id")
        .single();
      if (transcriptErr) throw new Error(`seed transcript: ${transcriptErr.message}`);

      // Zero-turn calls are always billed at 0, so the pack would never be
      // touched without a real turn on the transcript.
      const { error: turnsErr } = await db.from("voice_call_transcript_turns").insert([
        {
          transcript_id: (transcript as { id: string }).id,
          role: "caller",
          content: "Are you open?",
          turn_index: 0
        },
        {
          transcript_id: (transcript as { id: string }).id,
          role: "assistant",
          content: "Yes, until five.",
          turn_index: 1
        }
      ]);
      if (turnsErr) throw new Error(`seed turns: ${turnsErr.message}`);

      {
        const { error } = await db.from("voice_settlements").upsert(
          {
            call_control_id: callControlId,
            business_id: voiceBiz,
            telnyx_ended_at: endedAt.toISOString(),
            bridge_media_ended_at: endedAt.toISOString(),
            first_signal_at: endedAt.toISOString()
          },
          { onConflict: "call_control_id" }
        );
        if (error) throw new Error(`seed settlement: ${error.message}`);
      }

      const { data: settled, error: settleErr } = await db.rpc("voice_try_finalize_settlement", {
        p_call_control_id: callControlId
      });
      if (settleErr) throw new Error(`finalize: ${settleErr.message}`);
      expect(settled).toMatchObject({ ok: true, billable_seconds: 120 });
      expect((settled as { committed_bonus_seconds: number }).committed_bonus_seconds).toBe(120);

      // The pack actually paid for the call, and the included ledger did not.
      expect(await voiceBonusAvailable(db, voiceBiz)).toBe(480);
      const { data: usage } = await db
        .from("voice_billing_period_usage")
        .select("committed_included_seconds")
        .eq("business_id", voiceBiz)
        .single();
      expect((usage as { committed_included_seconds: number }).committed_included_seconds).toBe(0);
    });
  });
});

/**
 * The low-balance alert must count purchased packs.
 *
 * Before 20260822061519 the headroom formula read only the included pool, so
 * a tenant holding purchased minutes still got "running low" emails advising
 * them to buy the pack they already owned. With auto-reload live that becomes
 * self-contradictory: we would charge them, top them up, and email "running
 * low" about the same balance.
 */
describe("voice low-balance alerts count purchased bonus seconds", () => {
  const db = serviceDb();

  async function seedExhaustedVoiceTenant(label: string): Promise<string> {
    const businessId = await seedBusiness(db, label);
    await seedActiveSubscription(db, businessId);
    const periodStart = daysFromNow(-10);
    // Included pool fully spent: headroom is 0 without a pack.
    const { error } = await db.from("voice_billing_period_usage").insert({
      business_id: businessId,
      stripe_period_start: periodStart,
      tier_cap_seconds: 15_000,
      committed_included_seconds: 15_000,
      low_balance_alert_armed: true
    });
    if (error) throw new Error(`seed voice usage: ${error.message}`);
    return businessId;
  }

  async function claimedTargets(businessId: string): Promise<unknown[]> {
    const { data, error } = await db.rpc("voice_claim_low_balance_alert_targets", {
      p_threshold_seconds: 300
    });
    if (error) throw new Error(`claim targets: ${error.message}`);
    return (data as Array<{ business_id: string }>).filter((r) => r.business_id === businessId);
  }

  it("still alerts a tenant with no pack", async () => {
    const businessId = await seedExhaustedVoiceTenant("Voice low balance itest (no pack)");
    expect(await claimedTargets(businessId)).toHaveLength(1);
  });

  it("does NOT alert a tenant holding purchased minutes", async () => {
    const businessId = await seedExhaustedVoiceTenant("Voice low balance itest (has pack)");
    await grantVoice(db, businessId, `cs_${randomUUID()}`, 1_800);
    expect(await claimedTargets(businessId)).toHaveLength(0);
  });

  it("alerts again once the pack is nearly gone", async () => {
    const businessId = await seedExhaustedVoiceTenant("Voice low balance itest (pack spent)");
    const session = `cs_${randomUUID()}`;
    await grantVoice(db, businessId, session, 1_800);
    expect(await claimedTargets(businessId)).toHaveLength(0);

    // Burn the pack down under the 300 second threshold.
    await db
      .from("voice_bonus_grants")
      .update({ seconds_remaining: 120 })
      .eq("stripe_checkout_session_id", session);
    expect(await claimedTargets(businessId)).toHaveLength(1);
  });

  it("ignores a stored past expiry, which cannot pay for a call", async () => {
    const businessId = await seedExhaustedVoiceTenant("Voice low balance itest (expired pack)");
    const session = `cs_${randomUUID()}`;
    await grantVoice(db, businessId, session, 1_800);
    const { error } = await db
      .from("voice_bonus_grants")
      .update({ expires_at: daysFromNow(-1) })
      .eq("stripe_checkout_session_id", session);
    if (error) throw new Error(error.message);
    expect(await claimedTargets(businessId)).toHaveLength(1);
  });

  it("re-arms a business only when its total headroom is back above the threshold", async () => {
    const businessId = await seedExhaustedVoiceTenant("Voice low balance itest (re-arm)");
    // Alerted once, so the flag is now disarmed.
    expect(await claimedTargets(businessId)).toHaveLength(1);

    const { data: noPack } = await db.rpc("voice_sync_low_balance_alert_armed_for_business", {
      p_business_id: businessId,
      p_threshold_seconds: 300
    });
    expect(Number(noPack)).toBe(0);

    await grantVoice(db, businessId, `cs_${randomUUID()}`, 1_800);
    const { data: withPack } = await db.rpc("voice_sync_low_balance_alert_armed_for_business", {
      p_business_id: businessId,
      p_threshold_seconds: 300
    });
    expect(Number(withPack)).toBe(1);
  });
});
