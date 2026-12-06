import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  enqueueSmsJob,
  getSmsJob,
  seedBusiness,
  serviceDb,
  tickSmsWorker
} from "./harness";
import { startFakeApp, type FakeApp } from "./fake-app";

/**
 * Safe-Mode forward reservation lifecycle (PO review, PR #2206): the
 * forward reserved a slot BEFORE the Telnyx send and never released it
 * on a Telnyx reject, so every retry re-reserved and each failed attempt
 * burned another slot off the tenant's monthly pool. Against the REAL
 * sms-inbound-worker:
 *
 * 1. a Telnyx reject releases the reservation (daily_usage back to zero,
 *    job back to pending for a bounded retry);
 * 2. the retry re-reserves exactly once and the forward goes out, with
 *    the same Telnyx idempotency key on both attempts.
 */

const OWNER_PHONE = "+16025550199";
const CUSTOMER_PHONE = "+14165550188";
const INBOUND_TEXT = "Hi, need a quote please";

let db: SupabaseClient;
let app: FakeApp;

beforeAll(async () => {
  db = serviceDb();
  app = await startFakeApp();
});

beforeEach(async () => {
  await db
    .from("sms_inbound_jobs")
    .update({ status: "dead_letter", last_error: "itest_isolation_sweep" })
    .eq("status", "pending");
  app.clearScript();
});

afterAll(async () => {
  await app.close();
});

async function seedSafeModeBusiness(name: string): Promise<string> {
  const biz = await seedBusiness(db, name);
  const { error: bizErr } = await db
    .from("businesses")
    .update({ customer_channels_enabled: false })
    .eq("id", biz);
  if (bizErr) throw new Error(`business: ${bizErr.message}`);
  const { error: settingsErr } = await db.from("business_telnyx_settings").upsert({
    business_id: biz,
    forward_to_e164: OWNER_PHONE,
    telnyx_messaging_profile_id: "itest-profile",
    telnyx_sms_from_e164: "+16025550100"
  });
  if (settingsErr) throw new Error(`telnyx settings: ${settingsErr.message}`);
  return biz;
}

async function smsUsage(biz: string) {
  const { data } = await db
    .from("daily_usage")
    .select("sms_sent, sms_text_units")
    .eq("business_id", biz);
  return (data ?? []).reduce(
    (n, r) => ({
      smsSent: n.smsSent + Number((r as { sms_sent: number }).sms_sent ?? 0),
      units: n.units + Number((r as { sms_text_units: number }).sms_text_units ?? 0)
    }),
    { smsSent: 0, units: 0 }
  );
}

async function telemetryEvents(biz: string, eventType: string) {
  const { data } = await db
    .from("telemetry_events")
    .select("event_type, payload")
    .eq("event_type", eventType);
  return ((data ?? []) as Array<{ payload: Record<string, unknown> }>).filter(
    (e) => e.payload?.business_id === biz
  );
}

describe("safe mode forward reservation lifecycle (real sms worker)", () => {
  it("a Telnyx reject releases the reservation and the retry re-reserves and sends", async () => {
    const biz = await seedSafeModeBusiness("IT safe mode forward release");
    const jobId = await enqueueSmsJob(db, biz, CUSTOMER_PHONE, INBOUND_TEXT);
    const before = app.telnyxSends.length;

    // Attempt 1: Telnyx rejects. The reserve must be released, not held
    // for a retry that reserves again.
    app.scriptTelnyxError(500);
    await tickSmsWorker();

    const afterReject = await getSmsJob(db, jobId);
    expect(afterReject.status).toBe("pending");
    expect(afterReject.last_error ?? "").toContain("safe_mode_forward:telnyx_forward_500");
    expect(await smsUsage(biz)).toEqual({ smsSent: 0, units: 0 });
    expect(app.telnyxSends.slice(before)).toHaveLength(1);
    expect(await telemetryEvents(biz, "sms_worker_safe_mode_forward_failed")).toHaveLength(1);

    // Attempt 2: Telnyx healthy. The retry re-reserves exactly once and
    // the forward goes out with the same idempotency key.
    await tickSmsWorker();

    const afterRetry = await getSmsJob(db, jobId);
    expect(afterRetry.status).toBe("done");
    expect(await smsUsage(biz)).toEqual({ smsSent: 1, units: 1 });
    const sends = app.telnyxSends.slice(before);
    expect(sends).toHaveLength(2);
    expect(sends[0]?.body.to).toBe(OWNER_PHONE);
    expect(sends[1]?.body.to).toBe(OWNER_PHONE);
    expect(sends[0]?.body.text).toBe(sends[1]?.body.text);
    expect(sends[0]?.body.text).toContain(`[Safe Mode] From ${CUSTOMER_PHONE}: ${INBOUND_TEXT}`);
    expect(sends[0]?.idempotencyKey).not.toBeNull();
    expect(sends[1]?.idempotencyKey).toBe(sends[0]?.idempotencyKey);
    expect(await telemetryEvents(biz, "sms_worker_safe_mode_forwarded")).toHaveLength(1);
  });
});
