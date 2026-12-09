/**
 * Knowledge-contradiction alert fan-out, end to end against the REAL sweep,
 * the REAL dispatcher, and the REAL local Postgres: a seeded business whose
 * identity says one price and whose flow says another gets one owner alert.
 * The first sweep for a tenant with no prior conflict rows writes the
 * dashboard notification only. A tenant that already has a conflict row
 * gets the alert on every enabled channel. A disabled channel is skipped,
 * and a second sweep sends nothing again. The KYP false conflict
 * ($100/week beside $30/day) sends nothing at all. The alerts kill switch
 * defaults off, so this file turns it on for the suite.
 *
 * Why this lives in worker-integration, not tests/e2e: the sweep reads
 * business_configs, ai_flows, outbound logs, and knowledge_conflicts from
 * Supabase and the dispatcher writes notifications rows and meters SMS
 * against Postgres RPCs, so the path only exists where a real database
 * exists. The CI e2e job has no Supabase and no sender stubs, so a test
 * there could only fake the persistence and the sends, which would prove
 * nothing about the fan-out. This suite has both: local Supabase plus the
 * fake app on :8978 standing in for Telnyx, Resend, and Meta.
 *
 * Seams (kept minimal, and each one is named here):
 * - Sender HTTP is faked, not the sends: a fetch stub forwards Telnyx,
 *   Resend, and Meta Graph calls to the fake app, which records them and
 *   answers with fresh ids. The dispatcher, the meter, and the history rows
 *   are all real.
 * - scanAllBusinesses runs with an injected listBusinesses returning only
 *   the seeded tenant, so one file never sweeps another test's tenants.
 * - scheduleVault is injected as a recorder: the real one calls Next.js
 *   after(), which cannot run outside a request scope, and the vault
 *   re-seed itself is covered by the unit BDD test.
 * - Push has no real push service in this sandbox: web-push posts over
 *   HTTPS to the subscription endpoint, and the fake app is plain HTTP, so
 *   a subscribed device records an honest failed row, never a sent one.
 *   The test asserts the attempt and the recording, not a delivery that
 *   cannot happen here.
 */
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { generateVAPIDKeys } from "web-push";
import type { SupabaseClient } from "@supabase/supabase-js";
import { encryptIntegrationSecret } from "@/lib/integrations/secrets";
import { scanAllBusinesses, type ScanAllResult } from "@/lib/knowledge-contradictions/scan";
import type { BusinessRow } from "@/lib/db/businesses";
import {
  createFlow,
  seedBusiness,
  serviceDb,
  SUPABASE_URL
} from "./harness";
import { FAKE_APP_PORT, startFakeApp, type FakeApp } from "./fake-app";

let db: SupabaseClient;
let app: FakeApp;

const OWNER_PHONE = "+14805550199";
const OWNER_WA_ID = "14805550199";

/** App-code env the sweep and dispatcher read (the CI job only sets ITEST_*). */
function pointAppAtLocalStack(): void {
  const serviceKey =
    process.env.ITEST_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!serviceKey) {
    throw new Error(
      "ITEST_SERVICE_ROLE_KEY is not set. Export the service key from `supabase status`."
    );
  }
  process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
  process.env.SUPABASE_SERVICE_ROLE_KEY = serviceKey;
  process.env.TELNYX_API_KEY = "itest-telnyx-key";
  process.env.TELNYX_MESSAGING_PROFILE_ID = "itest-profile";
  process.env.RESEND_API_KEY = "itest-resend-key";
  process.env.INTEGRATIONS_ENCRYPTION_KEY = "itest-integrations-encryption-key";
  process.env.NEXT_PUBLIC_APP_URL = "https://ncw.example";
  // The sweep skips the whole run when this is unset. "1" is on.
  process.env.KNOWLEDGE_CONTRADICTION_ALERTS_ENABLED = "1";
  // web-push 4 has no default export: generateVAPIDKeys is a named export.
  const vapid = generateVAPIDKeys();
  process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
  process.env.VAPID_SUBJECT = "mailto:itest@example.com";
}

const realFetch = globalThis.fetch.bind(globalThis);

/**
 * Sender hosts ride the fake app; everything else (PostgREST, GoTrue)
 * passes through untouched.
 */
async function senderFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  if (
    url.startsWith("https://api.telnyx.com/") ||
    url.startsWith("https://api.resend.com/") ||
    url.startsWith("https://graph.facebook.com/")
  ) {
    const parsed = new URL(url);
    return realFetch(
      `http://127.0.0.1:${FAKE_APP_PORT}${parsed.pathname}${parsed.search}`,
      init
    );
  }
  return realFetch(input, init);
}

beforeAll(async () => {
  pointAppAtLocalStack();
  vi.stubGlobal("fetch", senderFetch);
  app = await startFakeApp();
  db = serviceDb();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

type SeedOpts = {
  name: string;
  identity: string;
  /** Null seeds no flow at all. */
  flowBody: string | null;
  prefs?: Record<string, unknown>;
  whatsapp?: boolean;
  push?: boolean;
};

type SeededTenant = { biz: string; ownerEmail: string; phoneNumberId: string | null };

/** Per-seed counter for WhatsApp phone_number_ids: keeps every tenant unique. */
let whatsappPhoneNumberSeq = 0;

async function seedTenant(opts: SeedOpts): Promise<SeededTenant> {
  const biz = await seedBusiness(db, opts.name);
  const ownerEmail = `owner+${biz.slice(0, 8)}@example.com`;
  // phone_number_id is globally unique, so each tenant gets its own.
  // Meta Graph ids are digits only: graphPathId rejects anything else
  // before any HTTP, so the old `itest-pn-<8 hex>` id failed every
  // WhatsApp send with "Invalid Meta Graph object id" and the fake app
  // never saw the request. Digits from the business id plus a
  // fixed-width counter keep every tenant unique without a letter.
  const phoneNumberId = opts.whatsapp
    ? `${biz.replace(/\D/g, "")}${String(whatsappPhoneNumberSeq++).padStart(4, "0")}`
    : null;
  const { error: cfgErr } = await db.from("business_configs").insert({
    business_id: biz,
    identity_md: opts.identity,
    soul_md: "",
    memory_md: ""
  });
  if (cfgErr) throw new Error(`seed config: ${cfgErr.message}`);
  if (opts.flowBody !== null) {
    await createFlow(db, biz, {
      version: 1,
      trigger: { channel: "manual", conditions: [] },
      steps: [{ id: "fee_reminder", type: "send_sms", body: opts.flowBody }]
    });
  }
  const { error: prefsErr } = await db.from("notification_preferences").insert({
    business_id: biz,
    // alert_email is text[]: one address per element, never a bare string.
    alert_email: [ownerEmail],
    phone_number: OWNER_PHONE,
    sms_urgent: true,
    email_urgent: true,
    whatsapp_urgent: true,
    push_urgent: true,
    dashboard_alerts: true,
    ...(opts.prefs ?? {})
  });
  if (prefsErr) throw new Error(`seed prefs: ${prefsErr.message}`);
  if (opts.whatsapp) {
    const encrypted = encryptIntegrationSecret("itest-whatsapp-token");
    if (!encrypted) throw new Error("seed whatsapp: encryption returned null");
    const { error: waErr } = await db.from("whatsapp_connections").insert({
      business_id: biz,
      waba_id: "itest-waba",
      phone_number_id: phoneNumberId,
      display_phone_number: "+14805550100",
      access_token_encrypted: encrypted,
      templates: { nc_owner_alert: { status: "APPROVED", language: "en_US" } },
      is_active: true,
      needs_reauth: false,
      last_healthy_at: null,
      reauth_email_count: 0,
      reauth_email_last_sent_at: null
    });
    if (waErr) throw new Error(`seed whatsapp: ${waErr.message}`);
  }
  if (opts.push) {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    const { error: pushErr } = await db.from("push_subscriptions").insert({
      business_id: biz,
      user_id: randomUUID(),
      endpoint: `http://127.0.0.1:${FAKE_APP_PORT}/push-delivery`,
      p256dh: ecdh.getPublicKey().toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
      device_label: "itest device",
      last_seen_at: new Date().toISOString(),
      revoked_at: null
    });
    if (pushErr) throw new Error(`seed push: ${pushErr.message}`);
  }
  return { biz, ownerEmail, phoneNumberId };
}

/** Run the real sweep over exactly one tenant; record vault-sync scheduling. */
async function sweepBusiness(
  biz: string
): Promise<{ result: ScanAllResult; vaultSyncs: string[] }> {
  const { data: bizRow, error } = await db
    .from("businesses")
    .select("*")
    .eq("id", biz)
    .single();
  if (error || !bizRow) {
    throw new Error(`sweepBusiness: business row missing: ${error?.message ?? "none"}`);
  }
  const vaultSyncs: string[] = [];
  const result = await scanAllBusinesses({
    listBusinesses: async () => [bizRow as BusinessRow],
    // Policy extraction is model-backed; the itest pins the
    // deterministic alert fan-out, so it contributes no policy facts.
    extractPolicies: async () => ({ ok: true, facts: [] }),
    scheduleVault: (businessId: string) => {
      vaultSyncs.push(businessId);
    }
  });
  return { result, vaultSyncs };
}

type NotificationHistoryRow = {
  delivery_channel: string;
  status: string;
  summary: string;
  payload: Record<string, unknown>;
};

async function notificationRows(biz: string): Promise<NotificationHistoryRow[]> {
  const { data, error } = await db
    .from("notifications")
    .select("delivery_channel, status, summary, payload")
    .eq("business_id", biz)
    .eq("kind", "knowledge_conflict")
    .order("created_at", { ascending: true });
  if (error) throw new Error(`notificationRows: ${error.message}`);
  return (data ?? []) as NotificationHistoryRow[];
}

type ConflictHistoryRow = { id: string; status: string; alerted_at: string | null };

async function conflictRows(biz: string): Promise<ConflictHistoryRow[]> {
  const { data, error } = await db
    .from("knowledge_conflicts")
    .select("id, status, alerted_at")
    .eq("business_id", biz);
  if (error) throw new Error(`conflictRows: ${error.message}`);
  return (data ?? []) as ConflictHistoryRow[];
}

function rowFor(rows: NotificationHistoryRow[], channel: string): NotificationHistoryRow | undefined {
  return rows.find((r) => r.delivery_channel === channel);
}

/**
 * A prior row makes this sweep not the tenant's first, so the new
 * conflict fans out to every channel instead of the dashboard only.
 * The fact key does not match the price the sweep will find, and no
 * notification is written, so the 7-day digest cap does not apply.
 */
async function seedPriorConflict(biz: string): Promise<void> {
  const { error } = await db.from("knowledge_conflicts").insert({
    business_id: biz,
    fact_key: "hours",
    fact_label: "business hours",
    kind: "hours",
    values: [],
    status: "resolved"
  });
  if (error) throw new Error(`seedPriorConflict: ${error.message}`);
}

const CONFLICT_IDENTITY = "Our weekly management fee is $100/week.";
const CONFLICT_FLOW_BODY = "Reminder: your weekly management fee is $200/week.";
const KYP_IDENTITY = "Our weekly management fee is $100/week. Ad spend runs $30/day.";
const KYP_FLOW_BODY = "Your ads spent $30/day this week.";

describe("knowledge-contradiction alert fan-out", () => {
  it("alerts on every enabled channel: dashboard, email, SMS, WhatsApp", async () => {
    const { biz, ownerEmail, phoneNumberId } = await seedTenant({
      name: "IT contradiction fan-out",
      identity: CONFLICT_IDENTITY,
      flowBody: CONFLICT_FLOW_BODY,
      whatsapp: true
    });
    await seedPriorConflict(biz);
    const telnyxBefore = app.telnyxSends.length;
    const resendBefore = app.resendSends.length;
    const metaBefore = app.metaWhatsAppSends.length;

    const { result, vaultSyncs } = await sweepBusiness(biz);

    expect(result.errors).toEqual([]);
    expect(result.scanned).toBe(1);
    expect(result.newConflicts).toBe(1);
    expect(result.deduped).toBe(0);
    expect(result.alertsSent).toBe(1);
    expect(vaultSyncs).toEqual([biz]);

    const conflicts = (await conflictRows(biz)).filter((row) => row.status === "open");
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.status).toBe("open");
    expect(conflicts[0]?.alerted_at).not.toBeNull();

    const rows = await notificationRows(biz);
    expect(rows.map((r) => r.delivery_channel).sort()).toEqual([
      "dashboard",
      "email",
      "sms",
      "whatsapp"
    ]);
    for (const row of rows) {
      expect(row.status).toBe("sent");
      expect(row.summary).toContain("$100/week");
      expect(row.summary).toContain("$200/week");
      expect(row.payload.conflict_ids).toEqual([conflicts[0]?.id]);
      expect(row.payload.fact_keys).toEqual(["price"]);
    }
    expect(rowFor(rows, "sms")?.payload.recipient).toBe(OWNER_PHONE);
    expect(rowFor(rows, "email")?.payload.recipient).toBe(ownerEmail);
    const wamid = rowFor(rows, "whatsapp")?.payload.wamid;
    expect(typeof wamid).toBe("string");
    expect(String(wamid)).toMatch(/^wamid\.fake-/);

    // The sends themselves, recorded by the fake app.
    expect(app.telnyxSends.length).toBe(telnyxBefore + 1);
    const sms = app.telnyxSends[telnyxBefore];
    expect(sms?.body.to).toBe(OWNER_PHONE);
    expect(sms?.body.text).toContain("Which is right?");
    expect(sms?.body.text).toContain("$100/week");
    expect(sms?.body.text).toContain("$200/week");
    expect(sms?.body.messaging_profile_id).toBe("itest-profile");

    expect(app.resendSends.length).toBe(resendBefore + 1);
    const email = app.resendSends[resendBefore];
    const recipients = Array.isArray(email?.body.to) ? email.body.to : [email?.body.to];
    expect(recipients).toContain(ownerEmail);
    expect(email?.body.subject).toContain("$100/week");

    expect(app.metaWhatsAppSends.length).toBe(metaBefore + 1);
    const wa = app.metaWhatsAppSends[metaBefore];
    expect(wa?.phoneNumberId).toBe(phoneNumberId);
    expect(wa?.body.to).toBe(OWNER_WA_ID);
    expect(wa?.body.template?.name).toBe("nc_owner_alert");
    const params = wa?.body.template?.components?.[0]?.parameters ?? [];
    expect(params[1]?.text).toContain("$100/week");

    // Push was never subscribed, so the dispatcher records nothing for it:
    // no row, not even a skip.
    expect(rowFor(rows, "push")).toBeUndefined();
  });

  it("sends once per contradiction: the next sweep re-alerts nothing", async () => {
    const { biz } = await seedTenant({
      name: "IT contradiction dedupe",
      identity: CONFLICT_IDENTITY,
      flowBody: CONFLICT_FLOW_BODY
    });

    const first = await sweepBusiness(biz);
    expect(first.result.alertsSent).toBe(1);
    expect(first.result.newConflicts).toBe(1);
    const rowsAfterFirst = await notificationRows(biz);
    // First sweep: the dashboard notification only, not SMS or email.
    expect(rowsAfterFirst).toHaveLength(1);
    expect(rowsAfterFirst[0]?.delivery_channel).toBe("dashboard");
    const telnyxBefore = app.telnyxSends.length;
    const resendBefore = app.resendSends.length;

    const second = await sweepBusiness(biz);

    expect(second.result.errors).toEqual([]);
    expect(second.result.scanned).toBe(1);
    expect(second.result.newConflicts).toBe(0);
    expect(second.result.deduped).toBe(1);
    expect(second.result.alertsSent).toBe(0);
    expect(second.vaultSyncs).toEqual([]);
    expect(await notificationRows(biz)).toHaveLength(1);
    expect(await conflictRows(biz)).toHaveLength(1);
    expect(app.telnyxSends.length).toBe(telnyxBefore);
    expect(app.resendSends.length).toBe(resendBefore);
  });

  it("skips a disabled channel and still delivers on the rest", async () => {
    const { biz, ownerEmail } = await seedTenant({
      name: "IT contradiction sms disabled",
      identity: CONFLICT_IDENTITY,
      flowBody: CONFLICT_FLOW_BODY,
      prefs: { sms_urgent: false },
      whatsapp: true
    });
    await seedPriorConflict(biz);
    const telnyxBefore = app.telnyxSends.length;
    const resendBefore = app.resendSends.length;
    const metaBefore = app.metaWhatsAppSends.length;

    const { result } = await sweepBusiness(biz);

    expect(result.errors).toEqual([]);
    expect(result.alertsSent).toBe(1);
    const rows = await notificationRows(biz);
    const sms = rowFor(rows, "sms");
    expect(sms?.status).toBe("skipped");
    expect(sms?.payload.reason).toBe("sms_urgent_disabled");
    expect(rowFor(rows, "dashboard")?.status).toBe("sent");
    expect(rowFor(rows, "email")?.status).toBe("sent");
    expect(rowFor(rows, "whatsapp")?.status).toBe("sent");
    expect(rowFor(rows, "email")?.payload.recipient).toBe(ownerEmail);
    // The SMS leg never reached Telnyx; the other sends still went out.
    expect(app.telnyxSends.length).toBe(telnyxBefore);
    expect(app.resendSends.length).toBe(resendBefore + 1);
    expect(app.metaWhatsAppSends.length).toBe(metaBefore + 1);
  });

  it("KYP false conflict: $100/week beside $30/day sends no alert", async () => {
    const { biz } = await seedTenant({
      name: "IT contradiction KYP false conflict",
      identity: KYP_IDENTITY,
      flowBody: KYP_FLOW_BODY
    });
    const telnyxBefore = app.telnyxSends.length;
    const resendBefore = app.resendSends.length;

    // Guard against a vacuous pass: prove the seeds the sweep must read are
    // actually there before asserting it found nothing to alert on.
    const { data: cfg } = await db
      .from("business_configs")
      .select("identity_md")
      .eq("business_id", biz)
      .single();
    expect(cfg?.identity_md).toContain("$30/day");
    const { data: flows } = await db
      .from("ai_flows")
      .select("definition")
      .eq("business_id", biz);
    expect(flows).toHaveLength(1);
    expect(JSON.stringify(flows?.[0]?.definition)).toContain("$30/day");

    const { result, vaultSyncs } = await sweepBusiness(biz);

    expect(result.errors).toEqual([]);
    expect(result.scanned).toBe(1);
    expect(result.newConflicts).toBe(0);
    expect(result.alertsSent).toBe(0);
    expect(vaultSyncs).toEqual([]);
    expect(await notificationRows(biz)).toHaveLength(0);
    expect(await conflictRows(biz)).toHaveLength(0);
    expect(app.telnyxSends.length).toBe(telnyxBefore);
    expect(app.resendSends.length).toBe(resendBefore);
  });

  it("push: a subscribed device is attempted and the failure is recorded", async () => {
    const { biz } = await seedTenant({
      name: "IT contradiction push attempt",
      identity: CONFLICT_IDENTITY,
      flowBody: CONFLICT_FLOW_BODY,
      push: true
    });
    await seedPriorConflict(biz);

    const { result } = await sweepBusiness(biz);

    expect(result.errors).toEqual([]);
    expect(result.alertsSent).toBe(1);
    const rows = await notificationRows(biz);
    expect(rowFor(rows, "dashboard")?.status).toBe("sent");
    expect(rowFor(rows, "email")?.status).toBe("sent");
    expect(rowFor(rows, "sms")?.status).toBe("sent");
    // No real push service exists in this sandbox, so the attempt fails at
    // the transport and the dispatcher records it as failed, never silent.
    const push = rowFor(rows, "push");
    expect(push?.status).toBe("failed");
    expect(String(push?.payload.reason ?? "")).toMatch(/^push_send_failed/);
    // A failed channel is noticed, not just recorded: one system error row.
    const { data: sysLogs, error: sysErr } = await db
      .from("system_logs")
      .select("event, level")
      .eq("business_id", biz)
      .eq("event", "alert_delivery_failed");
    if (sysErr) throw new Error(`system_logs: ${sysErr.message}`);
    expect(sysLogs).toHaveLength(1);
    expect(sysLogs?.[0]?.level).toBe("error");
  });
});
