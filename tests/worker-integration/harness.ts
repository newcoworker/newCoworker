/**
 * Harness for the ai-flow-worker integration suite: a REAL local Supabase
 * stack (`supabase start`, Postgres, PostgREST, RPCs, every migration) with
 * the REAL worker served by `supabase functions serve`. Tests seed rows with
 * the service-role client, tick the worker over HTTP exactly like pg_cron
 * does in production, and assert persisted state.
 *
 * This is the layer the in-process unit/e2e suites cannot reach: run
 * claiming and lease reclaim, revision bumps, wait_for_reply park/timeout
 * RPCs, sleep deferrals via earliest_claim_at, and step-row persistence.
 *
 * Required env (the CI job and local runs set these; see
 * .github/workflows/ci.yml `worker-integration`):
 *   ITEST_SUPABASE_URL        (default http://127.0.0.1:54321)
 *   ITEST_SERVICE_ROLE_KEY    (from `supabase status`)
 *   ITEST_ANON_KEY            (from `supabase status`; RLS clients in the
 *                              claim boundary test. The service role bypasses
 *                              RLS, so those cases cannot use it.)
 *   ITEST_CRON_SECRET         (must match the served worker's
 *                              INTERNAL_CRON_SECRET; default itest-cron-secret)
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { resumeAwaitingReplyRun } from "../../supabase/functions/_shared/ai_flows/wait_reply_resume";

export const SUPABASE_URL = (process.env.ITEST_SUPABASE_URL ?? "http://127.0.0.1:54321").replace(
  /\/$/,
  ""
);
const SERVICE_ROLE_KEY =
  process.env.ITEST_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
const CRON_SECRET = process.env.ITEST_CRON_SECRET ?? "itest-cron-secret";
const WORKER_URL = `${SUPABASE_URL}/functions/v1/ai-flow-worker`;

export function serviceDb(): SupabaseClient {
  if (!SERVICE_ROLE_KEY) {
    throw new Error(
      "ITEST_SERVICE_ROLE_KEY is not set, run `supabase status` and export the service role key."
    );
  }
  return createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

/** One worker tick, the exact POST pg_cron makes in production. */
export async function tickWorker(): Promise<{ ok: boolean; processed: number }> {
  const res = await fetch(WORKER_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${CRON_SECRET}`, "Content-Type": "application/json" },
    body: "{}"
  });
  if (!res.ok) {
    throw new Error(`worker tick ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  return (await res.json()) as { ok: boolean; processed: number };
}

/**
 * The local data API returns this when its database connection blips.
 * A write may or may not have committed. Seen on the usage-pack grant
 * itest: seedBusiness on 2026-10-05, and sms_bonus_texts_remaining on
 * 2026-10-22 (that read failure skipped the production deploy). A retry
 * keeps the assertion's contract. Reads are safe to repeat. Writes must
 * still tolerate a lost response whose row committed (see seedBusiness).
 */
function isTransientUpstream(message: string): boolean {
  return message.includes("invalid response was received from the upstream server");
}

export async function withTransientRetry<T extends { error: { message: string } | null }>(
  label: string,
  run: () => PromiseLike<T>
): Promise<T> {
  let lastMessage = "unknown";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const result = await run();
    if (!result.error) return result;
    lastMessage = result.error.message;
    if (!isTransientUpstream(lastMessage) || attempt === 3) break;
    await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
  }
  throw new Error(`${label}: ${lastMessage}`);
}

export async function seedBusiness(db: SupabaseClient, name: string): Promise<string> {
  const id = randomUUID();
  const row = {
    id,
    name,
    owner_email: `owner+${id.slice(0, 8)}@example.com`,
    tier: "standard",
    status: "online"
  };
  let lastMessage = "unknown";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const { error } = await db.from("businesses").insert(row);
    // 23505: the previous attempt committed and the response was lost.
    if (!error || error.code === "23505") return id;
    lastMessage = error.message;
    if (!isTransientUpstream(lastMessage) || attempt === 3) break;
    await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
  }
  throw new Error(`seedBusiness: ${lastMessage}`);
}

export async function seedContact(
  db: SupabaseClient,
  businessId: string,
  e164: string,
  over: Record<string, unknown> = {}
): Promise<void> {
  const { error } = await db.from("contacts").insert({
    business_id: businessId,
    customer_e164: e164,
    display_name: "Integration Lead",
    tags: [],
    ...over
  });
  if (error) throw new Error(`seedContact: ${error.message}`);
}

/**
 * IANA zones spanning the globe, for picking a contact clock that is
 * inside the first-touch 9-8 window right now. No single US zone is in
 * 9-8 at every hour (at 08:21 UTC none of them is), so the list runs
 * Honolulu to Auckland; at any hour some zone is in 9-8.
 */
const FIRST_TOUCH_OPEN_ZONES = [
  "Pacific/Honolulu",
  "America/Anchorage",
  "America/Los_Angeles",
  "America/Denver",
  "America/Chicago",
  "America/New_York",
  "America/Halifax",
  "America/Sao_Paulo",
  "Atlantic/Azores",
  "Europe/London",
  "Europe/Paris",
  "Africa/Cairo",
  "Asia/Dubai",
  "Asia/Karachi",
  "Asia/Kolkata",
  "Asia/Bangkok",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
  "Pacific/Auckland"
];

/** Local hour (0-23) of `now` in `timeZone`, via Intl like the 701 tests. */
function hourInZone(now: Date, timeZone: string): number {
  return Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "numeric",
      hourCycle: "h23"
    }).format(now)
  );
}

/**
 * A zone whose local time is inside the first-touch 9-8 window right now.
 * Prefers the evening band (17:00-19:00): still inside 9-8, so a first
 * webhook text goes out, but outside the 09:00-17:00 business-hours window
 * the skip-if-booked tests park their recovery runs on, so those
 * flow-window defers keep working (the flow window is read in the contact
 * zone when one is known). Falls back to any zone in 9-8.
 */
function firstTouchOpenZone(now = new Date()): string {
  for (const zone of FIRST_TOUCH_OPEN_ZONES) {
    const hour = hourInZone(now, zone);
    if (hour >= 17 && hour < 19) return zone;
  }
  for (const zone of FIRST_TOUCH_OPEN_ZONES) {
    const hour = hourInZone(now, zone);
    if (hour >= 9 && hour < 20) return zone;
  }
  return "America/New_York";
}

/**
 * Seed a contact whose stored zone is inside the first-touch 9-8 window
 * right now, so a first webhook text goes out during the test instead of
 * holding to 9 AM lead local. The stored zone uses source "contact_said",
 * which the inference always trusts, so the area code never overrides it.
 * The zone is a made-up test fixture (the contact's real location is not
 * under test here); it only sets the clock the first-touch gate reads.
 * Extra `over` fields (email, do_not_contact, ...) are preserved.
 */
export async function seedContactInFirstTouchWindow(
  db: SupabaseClient,
  businessId: string,
  e164: string,
  over: Record<string, unknown> = {}
): Promise<void> {
  await seedContact(db, businessId, e164, {
    timezone: firstTouchOpenZone(),
    timezone_source: "contact_said",
    ...over
  });
}

export async function createFlow(
  db: SupabaseClient,
  businessId: string,
  definition: Record<string, unknown>,
  enabled = true
): Promise<string> {
  const { data, error } = await db
    .from("ai_flows")
    .insert({ business_id: businessId, name: "Integration flow", enabled, definition })
    .select("id")
    .single();
  if (error) throw new Error(`createFlow: ${error.message}`);
  return (data as { id: string }).id;
}

export async function enqueueRun(
  db: SupabaseClient,
  flowId: string,
  businessId: string,
  trigger: Record<string, unknown>,
  vars: Record<string, unknown> = {},
  over: Record<string, unknown> = {}
): Promise<string> {
  const { data, error } = await db
    .from("ai_flow_runs")
    .insert({
      flow_id: flowId,
      business_id: businessId,
      status: "queued",
      context: { trigger, vars },
      ...over
    })
    .select("id")
    .single();
  if (error) throw new Error(`enqueueRun: ${error.message}`);
  return (data as { id: string }).id;
}

export type RunRow = {
  id: string;
  status: string;
  current_step: number;
  context: {
    trigger?: Record<string, unknown>;
    vars?: Record<string, unknown>;
    waiting_reply?: Record<string, unknown> | null;
  };
  revision: number;
  earliest_claim_at: string | null;
  respond_by_at: string | null;
  last_error: string | null;
};

export async function getRun(db: SupabaseClient, runId: string): Promise<RunRow> {
  const { data, error } = await db
    .from("ai_flow_runs")
    .select("id, status, current_step, context, revision, earliest_claim_at, respond_by_at, last_error")
    .eq("id", runId)
    .single();
  if (error) throw new Error(`getRun: ${error.message}`);
  return data as RunRow;
}

export async function getSteps(
  db: SupabaseClient,
  runId: string
): Promise<Array<{ step_index: number; step_type: string; status: string; result: unknown }>> {
  const { data, error } = await db
    .from("ai_flow_run_steps")
    .select("step_index, step_type, status, result")
    .eq("run_id", runId)
    .order("step_index");
  if (error) throw new Error(`getSteps: ${error.message}`);
  return data as Array<{ step_index: number; step_type: string; status: string; result: unknown }>;
}

export async function getContactTags(
  db: SupabaseClient,
  businessId: string,
  e164: string
): Promise<string[]> {
  const { data, error } = await db
    .from("contacts")
    .select("tags")
    .eq("business_id", businessId)
    .eq("customer_e164", e164)
    .single();
  if (error) throw new Error(`getContactTags: ${error.message}`);
  return ((data as { tags?: string[] }).tags ?? []) as string[];
}

/** Shift a run's timer columns so timeout/deferral paths run NOW. */
export async function ageRun(
  db: SupabaseClient,
  runId: string,
  patch: Partial<Record<"respond_by_at" | "earliest_claim_at" | "claimed_at", string | null>>
): Promise<void> {
  const { error } = await db.from("ai_flow_runs").update(patch).eq("id", runId);
  if (error) throw new Error(`ageRun: ${error.message}`);
}

export function minutesAgo(mins: number): string {
  return new Date(Date.now() - mins * 60_000).toISOString();
}

/** One sms-inbound-worker tick, the exact POST pg_cron makes. */
export async function tickSmsWorker(): Promise<{ ok: boolean; processed: number }> {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/sms-inbound-worker`, {
    method: "POST",
    headers: { Authorization: `Bearer ${CRON_SECRET}`, "Content-Type": "application/json" },
    body: "{}"
  });
  if (!res.ok) {
    throw new Error(`sms worker tick ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  return (await res.json()) as { ok: boolean; processed: number };
}

/** Seed a pending inbound SMS job in the Telnyx webhook envelope shape. */
export async function enqueueSmsJob(
  db: SupabaseClient,
  businessId: string,
  fromE164: string,
  text: string
): Promise<string> {
  const { data, error } = await db
    .from("sms_inbound_jobs")
    .insert({
      business_id: businessId,
      status: "pending",
      // Seeds bypass the webhook, so the reply decision is already final:
      // the coworker answers. Without the stamp the claim gate would hold
      // the job for the 60 second fallback.
      reply_decision_final_at: new Date().toISOString(),
      payload: { data: { payload: { from: { phone_number: fromE164 }, text } } }
    })
    .select("id")
    .single();
  if (error) throw new Error(`enqueueSmsJob: ${error.message}`);
  return (data as { id: string }).id;
}

export type SmsJobRow = {
  id: string;
  status: string;
  last_error: string | null;
  rowboat_reply_cached: string | null;
  rowboat_conversation_id: string | null;
  customer_e164: string | null;
};

export async function getSmsJob(db: SupabaseClient, jobId: string): Promise<SmsJobRow> {
  const { data, error } = await db
    .from("sms_inbound_jobs")
    .select("id, status, last_error, rowboat_reply_cached, rowboat_conversation_id, customer_e164")
    .eq("id", jobId)
    .single();
  if (error) throw new Error(`getSmsJob: ${error.message}`);
  return data as SmsJobRow;
}

/**
 * Resume a parked wait_for_reply run the way the telnyx-sms-inbound webhook
 * does. The webhook itself can't be invoked here because it verifies Telnyx's
 * Ed25519 signature, which a test cannot forge by design. Calls the same
 * shared helper the webhook uses (`resumeAwaitingReplyRun`).
 */
export async function resumeReplyLikeWebhook(
  db: SupabaseClient,
  businessId: string,
  fromE164: string,
  bodyText: string
): Promise<string[]> {
  const result = await resumeAwaitingReplyRun(db, businessId, fromE164, bodyText);
  return result.resumedIds;
}
