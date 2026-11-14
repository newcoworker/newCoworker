import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { seedBusiness, serviceDb, SUPABASE_URL } from "./harness";
import { startFakeApp, type FakeApp } from "./fake-app";

/**
 * The cap-alert receiver is not replayable without an atomic claim (PO
 * review, PR #2206): the old notifications function only SELECTed the
 * once-per-window guard row, so a replayed webhook or two concurrent
 * deliveries both sent the alert text. These cases drive the REAL
 * notifications function end to end:
 *
 * 1. replay: the same sms_cap_reached record POSTed twice sends once.
 * 2. concurrency: two simultaneous POSTs of the same record send once.
 * 3. timeout: a Telnyx failure releases the delivery claim, so the
 *    redelivery sends, replaying with the SAME stable Telnyx
 *    idempotency key (business + period).
 *
 * The guard row is marked directly (what sendCapAlertOnce does before
 * posting); the receiver's claim is what is under test, not the sender.
 */

const PERIOD_KEY = "2026-11-01";
const OWNER_PHONE = "+16025550188";
const SERVICE_KEY =
  process.env.ITEST_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";

let db: SupabaseClient;
let app: FakeApp;

beforeAll(async () => {
  if (!SERVICE_KEY) {
    throw new Error("ITEST_SERVICE_ROLE_KEY is not set, see harness.ts");
  }
  db = serviceDb();
  app = await startFakeApp();
});

beforeEach(async () => {
  app.clearScript();
});

afterAll(async () => {
  await app.close();
});

async function seedCapAlertBusiness(name: string): Promise<string> {
  const biz = await seedBusiness(db, name);
  const { error: prefsErr } = await db
    .from("notification_preferences")
    .insert({ business_id: biz, phone_number: OWNER_PHONE });
  if (prefsErr) throw new Error(`prefs: ${prefsErr.message}`);
  const { error: settingsErr } = await db.from("business_telnyx_settings").upsert({
    business_id: biz,
    telnyx_messaging_profile_id: "itest-profile",
    telnyx_sms_from_e164: "+16025550100"
  });
  if (settingsErr) throw new Error(`telnyx settings: ${settingsErr.message}`);
  const { data: marked, error: markErr } = await db.rpc("mark_usage_cap_alert", {
    p_business_id: biz,
    p_cap_kind: "sms_monthly",
    p_period_key: PERIOD_KEY
  });
  if (markErr) throw new Error(`mark: ${markErr.message}`);
  if (marked !== true) throw new Error("mark: guard row already claimed");
  return biz;
}

async function postCapAlert(recordId: string, biz: string): Promise<void> {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/notifications`, {
    method: "POST",
    headers: { Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "INSERT",
      table: "coworker_logs",
      record: {
        id: recordId,
        business_id: biz,
        task_type: "sms_cap_reached",
        status: "urgent_alert",
        log_payload: { period_key: PERIOD_KEY },
        created_at: new Date().toISOString()
      }
    })
  });
  if (!res.ok) {
    throw new Error(`notifications ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
}

async function capSmsRows(biz: string) {
  const { data } = await db
    .from("notifications")
    .select("delivery_channel, status, payload")
    .eq("business_id", biz)
    .eq("payload->>taskType", "sms_cap_reached")
    .eq("delivery_channel", "sms");
  return (data ?? []) as Array<{
    status: string;
    payload: Record<string, unknown>;
  }>;
}

async function deliveryClaims(biz: string) {
  const { data } = await db
    .from("sms_cap_alert_deliveries")
    .select("business_id")
    .eq("business_id", biz);
  return data ?? [];
}

describe("sms cap alert delivery claim (real notifications function)", () => {
  it("a replayed cap alert sends exactly once", async () => {
    const biz = await seedCapAlertBusiness("IT cap alert replay");
    const recordId = crypto.randomUUID();
    const before = app.telnyxSends.length;

    await postCapAlert(recordId, biz);
    await postCapAlert(recordId, biz);

    const sends = app.telnyxSends.slice(before);
    expect(sends).toHaveLength(1);
    expect(sends[0]?.body.to).toBe(OWNER_PHONE);
    expect(sends[0]?.idempotencyKey).toBe(`ncw-cap-alert-sms-${biz}-${PERIOD_KEY}`);

    const rows = await capSmsRows(biz);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.status).sort()).toEqual(["sent", "skipped"]);
    expect(
      rows.find((r) => r.status === "skipped")?.payload?.reason
    ).toBe("cap_alert_already_delivered");
    expect(await deliveryClaims(biz)).toHaveLength(1);
  });

  it("two concurrent deliveries of the same alert send exactly once", async () => {
    const biz = await seedCapAlertBusiness("IT cap alert concurrency");
    const recordId = crypto.randomUUID();
    const before = app.telnyxSends.length;

    await Promise.all([postCapAlert(recordId, biz), postCapAlert(recordId, biz)]);

    expect(app.telnyxSends.slice(before)).toHaveLength(1);
    const rows = await capSmsRows(biz);
    expect(rows.map((r) => r.status).sort()).toEqual(["sent", "skipped"]);
    expect(await deliveryClaims(biz)).toHaveLength(1);
  });

  it("a Telnyx failure releases the claim so the redelivery sends with the same key", async () => {
    const biz = await seedCapAlertBusiness("IT cap alert timeout");
    const recordId = crypto.randomUUID();
    const before = app.telnyxSends.length;

    app.scriptTelnyxError(500);
    await postCapAlert(recordId, biz);

    const failed = app.telnyxSends.slice(before);
    expect(failed).toHaveLength(1);
    const failedRows = await capSmsRows(biz);
    expect(failedRows).toHaveLength(1);
    expect(failedRows[0]?.status).toBe("failed");
    // The claim is released on the send failure: the owner must still be
    // alerted for this window when the record is redelivered.
    expect(await deliveryClaims(biz)).toHaveLength(0);

    await postCapAlert(recordId, biz);

    const sends = app.telnyxSends.slice(before);
    expect(sends).toHaveLength(2);
    expect(sends[1]?.idempotencyKey).toBe(failed[0]?.idempotencyKey);
    expect(sends[1]?.idempotencyKey).toBe(`ncw-cap-alert-sms-${biz}-${PERIOD_KEY}`);
    const rows = await capSmsRows(biz);
    expect(rows.map((r) => r.status).sort()).toEqual(["failed", "sent"]);
    expect(await deliveryClaims(biz)).toHaveLength(1);
  });
});
