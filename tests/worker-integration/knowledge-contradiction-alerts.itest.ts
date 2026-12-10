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
import { KNOWLEDGE_CONFLICTS_HREF } from "@/lib/knowledge-contradictions/detect";
import { extractPolicyFacts, type PolicySource } from "@/lib/knowledge-contradictions/policy";
import { dismissConflict, resolveConflict } from "@/lib/knowledge-contradictions/resolve";
import { scanAllBusinesses, type ScanAllResult } from "@/lib/knowledge-contradictions/scan";
import { ownerAlertSentence } from "@/lib/notifications/dispatch";
import type { BusinessRow } from "@/lib/db/businesses";
import {
  createFlow,
  seedBusiness,
  seedContact,
  serviceDb,
  SUPABASE_URL
} from "./harness";
import { FAKE_APP_PORT, startFakeApp, type FakeApp } from "./fake-app";

// Confirming a conflict rewrites identity through updateBusinessKnowledgeCore,
// which schedules the vault and the graph extract with next/server after().
// after() throws outside a request. The sweep already injects its own
// scheduleVault. This keeps the real rewrite on the local database.
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, after: () => {} };
});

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

/**
 * Dec 9 dry run, synthetic stand-ins.
 *
 * Harbor Line mirrors the international replacing sentence.
 * Harbor Studio mirrors own-organization contact suppression plus a
 * memory-fact phone. Maple Plumbing mirrors a plain US business-phone
 * disagreement. North Gym mirrors the US phone disagreement that sits
 * beside a refund guardrail and a completion-reward promo, which must
 * not become a refund-policy conflict. Quiet Books and Cedar Desk are
 * clean. Cedar Desk lists many external contact phones, two of them as
 * "call us" lines: two is enough that a missed suppression would open a
 * phone conflict, and a third rival would blow the three-value cap and
 * hide the miss.
 */

const HARBOR_LINE_PHONE = "+852 5550 8192";
const HARBOR_LINE_MEMORY =
  "The contact number is (+852 5550 0607, replacing +852 5550 8192).";
const HARBOR_REPLACING_MEMORY =
  "The contact number is +852 5550 0607 (replacing +852 5550 8192).";
const STUDIO_PHONE = "+15555559038";
const STUDIO_FACT_PHONE = "+15555555926";
const MAPLE_PHONE = "+15555553760";
const MAPLE_OTHER = "+15555556365";
const NORTH_PHONE = "+15555559005";
const NORTH_OTHER = "+15555552372";
const NORTH_SOUL = "Never offer or discuss refunds.";
const NORTH_PROMO = "Finish the challenge and get a $50 back completion reward.";
const QUIET_PHONE = "+15555550160";
const CEDAR_PHONE = "+15555550140";
const CEDAR_CALL_US = ["+15555550141", "+15555550142"];
const CEDAR_EXTRA_CONTACTS = [
  "+15555550143",
  "+15555550144",
  "+15555550145",
  "+15555550146",
  "+15555550147",
  "+15555550148"
];
const STUDIO_CALL_US = ["+15555550111", "+15555550112"];
const STUDIO_EXTRA_CONTACTS = [
  "+15555550121",
  "+15555550122",
  "+15555550123",
  "+15555550124",
  "+15555550125",
  "+15555550126"
];

type DrySeed = {
  name: string;
  phone: string;
  identity: string;
  soul?: string;
  memory?: string;
  /** Memory-fact phone on the business's own organization. */
  memoryFactPhone?: string;
  /** Phones written as "call us" that belong to contacts, not the business. */
  callUsContacts?: string[];
  extraContacts?: string[];
};

type SeededDry = { biz: string; seed: DrySeed };

function mislabeledRefunds(sources: PolicySource[]): Array<{
  kind: "refund";
  statement: string;
  confidence: "high";
  sourceIndex: number;
}> {
  const facts: Array<{
    kind: "refund";
    statement: string;
    confidence: "high";
    sourceIndex: number;
  }> = [];
  sources.forEach((source, sourceIndex) => {
    const text = source.text.toLowerCase();
    if (text.includes("never offer or discuss refunds")) {
      facts.push({
        kind: "refund",
        statement: "never offer or discuss refunds",
        confidence: "high",
        sourceIndex
      });
      facts.push({
        kind: "refund",
        statement: "no refunds",
        confidence: "high",
        sourceIndex
      });
    }
    if (text.includes("$50 back completion reward")) {
      facts.push({
        kind: "refund",
        statement: "$50 back completion reward",
        confidence: "high",
        sourceIndex
      });
    }
  });
  return facts;
}

async function seedDryBusiness(seed: DrySeed): Promise<SeededDry> {
  const biz = await seedBusiness(db, seed.name);
  const ownerEmail = `owner+${biz.slice(0, 8)}@example.com`;
  const { error: phoneErr } = await db.from("businesses").update({ phone: seed.phone }).eq("id", biz);
  if (phoneErr) throw new Error(`seed phone: ${phoneErr.message}`);
  const { error: cfgErr } = await db.from("business_configs").insert({
    business_id: biz,
    identity_md: seed.identity,
    soul_md: seed.soul ?? "",
    memory_md: seed.memory ?? ""
  });
  if (cfgErr) throw new Error(`seed config: ${cfgErr.message}`);
  const { error: prefsErr } = await db.from("notification_preferences").insert({
    business_id: biz,
    alert_email: [ownerEmail],
    phone_number: OWNER_PHONE,
    sms_urgent: true, // pragma: allowlist secret
    email_urgent: true, // pragma: allowlist secret
    whatsapp_urgent: true, // pragma: allowlist secret
    push_urgent: true, // pragma: allowlist secret
    dashboard_alerts: true, // pragma: allowlist secret
    knowledge_contradiction_alerts: true // pragma: allowlist secret
  });
  if (prefsErr) throw new Error(`seed prefs: ${prefsErr.message}`);
  if (seed.memoryFactPhone) {
    const { data: entity, error: entityErr } = await db
      .from("memory_entities")
      .insert({
        business_id: biz,
        kind: "organization",
        canonical_name: seed.name,
        aliases: [],
        phones: [seed.memoryFactPhone],
        emails: [],
        customer_e164: null,
        source: "business_profile",
        trust: 3
      })
      .select("id")
      .single();
    if (entityErr || !entity) throw new Error(`seed entity: ${entityErr?.message ?? "none"}`);
    const { error: factErr } = await db.from("memory_facts").insert({
      business_id: biz,
      subject_entity_id: (entity as { id: string }).id,
      predicate: "phone",
      object_value: seed.memoryFactPhone,
      source_text: seed.memoryFactPhone,
      source: "owner_chat",
      trust: 3,
      active: true // pragma: allowlist secret
    });
    if (factErr) throw new Error(`seed fact: ${factErr.message}`);
    // A contact row that stores the same number must not hide the business
    // memory fact. Own-org phones are not contacts; this row is.
    await seedContact(db, biz, seed.memoryFactPhone, { display_name: "Same Number Contact" });
  }
  const contactPhones = [...(seed.callUsContacts ?? []), ...(seed.extraContacts ?? [])];
  for (const phone of contactPhones) {
    await seedContact(db, biz, phone);
  }
  if ((seed.callUsContacts ?? []).length > 0) {
    const { error: vendorErr } = await db.from("memory_entities").insert({
      business_id: biz,
      kind: "organization",
      canonical_name: "Vendor Supply",
      aliases: [],
      phones: seed.callUsContacts,
      emails: [],
      customer_e164: null,
      source: "website",
      trust: 2
    });
    if (vendorErr) throw new Error(`seed vendor: ${vendorErr.message}`);
  }
  return { biz, seed };
}

type ConflictDetail = {
  id: string;
  status: string;
  kind: string;
  fact_key: string;
  alerted_at: string | null;
};

async function conflictDetails(biz: string): Promise<ConflictDetail[]> {
  const { data, error } = await db
    .from("knowledge_conflicts")
    .select("id, status, kind, fact_key, alerted_at")
    .eq("business_id", biz);
  if (error) throw new Error(`conflictDetails: ${error.message}`);
  return (data ?? []) as ConflictDetail[];
}

async function sweepIds(ids: string[]): Promise<{
  result: ScanAllResult;
  vaultSyncs: string[];
  policyFacts: Map<string, number>;
  guardrailModelCalls: number;
}> {
  const { data, error } = await db.from("businesses").select("*").in("id", ids);
  if (error || !data) throw new Error(`sweepIds: ${error?.message ?? "none"}`);
  const vaultSyncs: string[] = [];
  const policyFacts = new Map<string, number>();
  let guardrailModelCalls = 0;
  const result = await scanAllBusinesses({
    listBusinesses: async () => data as BusinessRow[],
    extractPolicies: async (businessId, sources) => {
      const mislabels = mislabeledRefunds(sources);
      const previousKey = process.env.GOOGLE_API_KEY;
      if (!previousKey) process.env.GOOGLE_API_KEY = "itest-policy-key";
      try {
        const extracted = await extractPolicyFacts(businessId, sources, {
          generate: async () => {
            if (mislabels.length > 0) guardrailModelCalls += 1;
            return {
              text: JSON.stringify({ facts: mislabels }),
              usage: { promptTokens: 0, outputTokens: 0 }
            };
          }
        });
        policyFacts.set(businessId, extracted.ok ? extracted.facts.length : -1);
        return extracted;
      } finally {
        if (!previousKey) delete process.env.GOOGLE_API_KEY;
      }
    },
    scheduleVault: (businessId: string) => {
      vaultSyncs.push(businessId);
    }
  });
  return { result, vaultSyncs, policyFacts, guardrailModelCalls };
}

function expectMaskedPhoneSummary(summary: string, last4s: string[], rawNumbers: string[]): void {
  for (const last4 of last4s) {
    expect(summary).toContain(`***-***-${last4}`);
  }
  expect(summary).toContain("Which is right?");
  expect(summary).toContain(
    "Tap a card to pick the right value, or tell your AI in dashboard chat."
  );
  for (const raw of rawNumbers) {
    expect(summary).not.toContain(raw);
  }
}

const DRY_SEEDS: DrySeed[] = [
  {
    name: "Harbor Line",
    phone: HARBOR_LINE_PHONE,
    identity: `Business phone: ${HARBOR_LINE_PHONE}.`,
    memory: HARBOR_LINE_MEMORY
  },
  {
    name: "Harbor Studio",
    phone: STUDIO_PHONE,
    identity: `Business phone: ${STUDIO_PHONE}.`,
    memory: STUDIO_CALL_US.map((phone) => `Call us at ${phone}.`).join("\n"),
    memoryFactPhone: STUDIO_FACT_PHONE,
    callUsContacts: STUDIO_CALL_US,
    extraContacts: STUDIO_EXTRA_CONTACTS
  },
  {
    name: "Maple Plumbing",
    phone: MAPLE_PHONE,
    identity: `Business phone: ${MAPLE_OTHER}.`
  },
  {
    name: "North Gym",
    phone: NORTH_PHONE,
    identity: `Business phone: ${NORTH_OTHER}.`,
    soul: NORTH_SOUL,
    memory: `Alex's personal line: ${NORTH_OTHER}. The business line is ${NORTH_PHONE}. ${NORTH_PROMO}`
  },
  {
    name: "Quiet Books",
    phone: QUIET_PHONE,
    identity: `Business phone: ${QUIET_PHONE}.`
  },
  {
    name: "Cedar Desk",
    phone: CEDAR_PHONE,
    identity: `Business phone: ${CEDAR_PHONE}.`,
    memory: CEDAR_CALL_US.map((phone) => `Call us at ${phone}.`).join("\n"),
    callUsContacts: CEDAR_CALL_US,
    extraContacts: CEDAR_EXTRA_CONTACTS
  }
];

describe("Dec 9 dry-run phone conflicts", () => {
  it("first sweep dashboards the four real conflicts and the next sweep sends nothing", async () => {
    const seeded: SeededDry[] = [];
    for (const seed of DRY_SEEDS) seeded.push(await seedDryBusiness(seed));
    const byName = new Map(seeded.map((row) => [row.seed.name, row.biz]));
    const harbor = byName.get("Harbor Line") as string;
    const studio = byName.get("Harbor Studio") as string;
    const maple = byName.get("Maple Plumbing") as string;
    const north = byName.get("North Gym") as string;
    const quiet = byName.get("Quiet Books") as string;
    const cedar = byName.get("Cedar Desk") as string;
    const conflictIds = [harbor, studio, maple, north];
    const cleanIds = [quiet, cedar];
    const telnyxBefore = app.telnyxSends.length;
    const resendBefore = app.resendSends.length;

    const first = await sweepIds(seeded.map((row) => row.biz));

    expect(first.result.errors).toEqual([]);
    expect(first.result.scanned).toBe(6);
    expect(first.result.newConflicts).toBe(4);
    expect(first.result.alertsSent).toBe(4);
    expect(first.result.deduped).toBe(0);
    expect(new Set(first.vaultSyncs)).toEqual(new Set(conflictIds));
    expect(first.vaultSyncs).toHaveLength(4);
    expect(first.guardrailModelCalls).toBe(1);
    expect(first.policyFacts.get(north)).toBe(0);
    expect(app.telnyxSends.length).toBe(telnyxBefore);
    expect(app.resendSends.length).toBe(resendBefore);

    const expectedMasks: Record<string, { last4s: string[]; raw: string[] }> = {
      [harbor]: {
        last4s: ["8192", "0607"],
        raw: ["+852", "5550"]
      },
      [studio]: {
        last4s: ["9038", "5926"],
        raw: [STUDIO_PHONE, STUDIO_FACT_PHONE, ...STUDIO_CALL_US]
      },
      [maple]: {
        last4s: ["3760", "6365"],
        raw: [MAPLE_PHONE, MAPLE_OTHER]
      },
      [north]: {
        last4s: ["9005", "2372"],
        raw: [NORTH_PHONE, NORTH_OTHER, "refund", "$50"]
      }
    };
    for (const biz of conflictIds) {
      const conflicts = await conflictDetails(biz);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]?.status).toBe("open");
      expect(conflicts[0]?.kind).toBe("phone");
      expect(conflicts[0]?.fact_key).toBe("phone");
      expect(conflicts[0]?.alerted_at).not.toBeNull();
      const notes = await notificationRows(biz);
      expect(notes).toHaveLength(1);
      expect(notes[0]?.delivery_channel).toBe("dashboard");
      expect(notes[0]?.status).toBe("sent");
      const masks = expectedMasks[biz] as { last4s: string[]; raw: string[] };
      expectMaskedPhoneSummary(notes[0]?.summary ?? "", masks.last4s, masks.raw);
      expect(notes[0]?.payload.fact_keys).toEqual(["phone"]);
      expect(notes[0]?.payload.conflict_ids).toEqual([conflicts[0]?.id]);
    }
    const northConflicts = await conflictDetails(north);
    expect(northConflicts.filter((row) => row.kind !== "phone")).toEqual([]);
    expect(northConflicts.filter((row) => row.fact_key.startsWith("policy:"))).toEqual([]);

    for (const biz of cleanIds) {
      expect(await conflictDetails(biz)).toEqual([]);
      expect(await notificationRows(biz)).toEqual([]);
    }

    const telnyxAfterFirst = app.telnyxSends.length;
    const resendAfterFirst = app.resendSends.length;
    const second = await sweepIds(seeded.map((row) => row.biz));

    expect(second.result.errors).toEqual([]);
    expect(second.result.scanned).toBe(6);
    expect(second.result.newConflicts).toBe(0);
    expect(second.result.deduped).toBe(4);
    expect(second.result.alertsSent).toBe(0);
    expect(second.vaultSyncs).toEqual([]);
    expect(app.telnyxSends.length).toBe(telnyxAfterFirst);
    expect(app.resendSends.length).toBe(resendAfterFirst);
    for (const biz of conflictIds) {
      expect(await notificationRows(biz)).toHaveLength(1);
      expect(await conflictDetails(biz)).toHaveLength(1);
    }
    for (const biz of cleanIds) {
      expect(await notificationRows(biz)).toEqual([]);
      expect(await conflictDetails(biz)).toEqual([]);
    }
  });

  it("confirming the +852 number drops the replacing clause and leaves one number", async () => {
    const { biz } = await seedDryBusiness({
      name: "Harbor Line Confirm",
      phone: HARBOR_LINE_PHONE,
      identity: `Business phone: ${HARBOR_LINE_PHONE}.`,
      memory: HARBOR_REPLACING_MEMORY
    });
    const first = await sweepBusiness(biz);
    expect(first.result.errors).toEqual([]);
    expect(first.result.newConflicts).toBe(1);
    const open = (await conflictDetails(biz)).filter((row) => row.status === "open");
    expect(open).toHaveLength(1);

    const confirmed = await resolveConflict(biz, open[0]?.id ?? "", "+852 5550 0607", "itest-owner", {
      scheduleVault: () => {}
    });
    expect(confirmed.ok, confirmed.message).toBe(true); // pragma: allowlist secret
    expect(confirmed.edits.filter((edit) => edit.status === "failed")).toEqual([]);

    const { data: cfg, error: cfgErr } = await db
      .from("business_configs")
      .select("identity_md, memory_md")
      .eq("business_id", biz)
      .single();
    if (cfgErr) throw new Error(`read config: ${cfgErr.message}`);
    expect(cfg?.memory_md).toBe("The contact number is +852 5550 0607.");
    expect(cfg?.memory_md).not.toContain("replacing");
    expect(cfg?.memory_md).not.toContain("8192");
    expect(cfg?.identity_md).toBe("Business phone: +852 5550 0607.");
    // The stored column already matched the identity sentence, so the
    // conflict's 8192 location is that sentence, not businesses.phone.
    // Confirming the other number rewrites the documents and leaves the
    // column for a later sweep, which the resolved row then suppresses.
    const { data: bizRow, error: bizErr } = await db
      .from("businesses")
      .select("phone")
      .eq("id", biz)
      .single();
    if (bizErr) throw new Error(`read phone: ${bizErr.message}`);
    expect(bizRow?.phone).toBe(HARBOR_LINE_PHONE);

    const again = await sweepBusiness(biz);
    expect(again.result.newConflicts).toBe(0);
    expect(again.result.alertsSent).toBe(0);
    const rows = await conflictDetails(biz);
    expect(rows.map((row) => row.status)).toEqual(["resolved"]);
  });

  it("dismissing both-are-right keeps the text and does not detect the same conflict again", async () => {
    const { biz } = await seedDryBusiness({
      name: "Maple Plumbing Dismiss",
      phone: MAPLE_PHONE,
      identity: `Business phone: ${MAPLE_OTHER}.`
    });
    const first = await sweepBusiness(biz);
    expect(first.result.newConflicts).toBe(1);
    const open = await conflictDetails(biz);
    expect(open).toHaveLength(1);
    const { data: before, error: beforeErr } = await db
      .from("business_configs")
      .select("identity_md")
      .eq("business_id", biz)
      .single();
    if (beforeErr) throw new Error(`read before: ${beforeErr.message}`);

    const dismissed = await dismissConflict(biz, open[0]?.id ?? "", "itest-owner", {
      scheduleVault: () => {}
    });
    expect(dismissed.ok, dismissed.message).toBe(true); // pragma: allowlist secret
    const afterDismiss = await conflictDetails(biz);
    expect(afterDismiss).toHaveLength(1);
    expect(afterDismiss[0]?.status).toBe("dismissed");
    const { data: after, error: afterErr } = await db
      .from("business_configs")
      .select("identity_md")
      .eq("business_id", biz)
      .single();
    if (afterErr) throw new Error(`read after: ${afterErr.message}`);
    expect(after?.identity_md).toBe(before?.identity_md);
    const { data: phoneRow, error: phoneErr } = await db
      .from("businesses")
      .select("phone")
      .eq("id", biz)
      .single();
    if (phoneErr) throw new Error(`read phone: ${phoneErr.message}`);
    expect(phoneRow?.phone).toBe(MAPLE_PHONE);

    const notesBefore = (await notificationRows(biz)).length;
    const telnyxBefore = app.telnyxSends.length;
    const resendBefore = app.resendSends.length;
    const again = await sweepBusiness(biz);
    expect(again.result.errors).toEqual([]);
    expect(again.result.newConflicts).toBe(0);
    expect(again.result.alertsSent).toBe(0);
    const still = await conflictDetails(biz);
    expect(still).toHaveLength(1);
    expect(still[0]?.status).toBe("dismissed");
    expect(await notificationRows(biz)).toHaveLength(notesBefore);
    expect(app.telnyxSends.length).toBe(telnyxBefore);
    expect(app.resendSends.length).toBe(resendBefore);
  });

  it("a new conflict after a resolved one, outside the 7-day cap, texts the exact alert", async () => {
    const { biz } = await seedTenant({
      name: "IT dry-run later SMS",
      identity: CONFLICT_IDENTITY,
      flowBody: CONFLICT_FLOW_BODY
    });
    await seedPriorConflict(biz);
    const createdAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const { data: stale, error: staleErr } = await db
      .from("notifications")
      .insert({
        id: randomUUID(),
        business_id: biz,
        delivery_channel: "dashboard",
        status: "sent",
        kind: "knowledge_conflict",
        summary: "Older digest from a previous week.",
        payload: {},
        created_at: createdAt
      })
      .select("id, created_at")
      .single();
    if (staleErr || !stale) throw new Error(`seed stale digest: ${staleErr?.message ?? "none"}`);
    const ageMs = Date.now() - Date.parse((stale as { created_at: string }).created_at);
    expect(ageMs).toBeGreaterThan(7 * 24 * 60 * 60 * 1000);

    const telnyxBefore = app.telnyxSends.length;
    const resendBefore = app.resendSends.length;
    const { result } = await sweepBusiness(biz);

    expect(result.errors).toEqual([]);
    expect(result.newConflicts).toBe(1);
    expect(result.alertsSent).toBe(1);
    expect(app.telnyxSends.length).toBe(telnyxBefore + 1);
    expect(app.resendSends.length).toBe(resendBefore + 1);
    const smsNotes = (await notificationRows(biz)).filter(
      (row) => row.delivery_channel === "sms" && row.status === "sent"
    );
    expect(smsNotes).toHaveLength(1);
    const summary = smsNotes[0]?.summary ?? "";
    expect(summary).toContain("$100/week");
    expect(summary).toContain("$200/week");
    const sms = app.telnyxSends[telnyxBefore];
    expect(sms?.body.to).toBe(OWNER_PHONE);
    expect(sms?.body.text).toBe(
      `New Coworker Alert: ${ownerAlertSentence(summary)} Details: https://ncw.example${KNOWLEDGE_CONFLICTS_HREF}` // pragma: allowlist secret
    );
  });
});
