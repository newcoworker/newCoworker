#!/usr/bin/env tsx
/**
 * CI render-smoke check: build the app, start it against a LOCAL Supabase
 * with seeded test businesses on Starter, Standard and Enterprise, sign in
 * as each, request every dashboard route and fail on any server render
 * error. Non-prod only; the job must only ever talk to the local stack.
 *
 * Run by the `render-smoke` job in .github/workflows/ci.yml (see
 * docs/render-smoke.md for the local recipe). The job starts the app and
 * passes it RENDER_SMOKE_SERVER_LOG so the server log is scanned too.
 *
 * Usage (local):
 *   supabase start
 *   npm run build
 *   NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321 \
 *   NEXT_PUBLIC_SUPABASE_ANON_KEY=<anon> \
 *   SUPABASE_SERVICE_ROLE_KEY=<service> npm start > /tmp/render-smoke-app.log 2>&1 &
 *   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=<service> \
 *   SUPABASE_ANON_KEY=<anon> RENDER_SMOKE_SERVER_LOG=/tmp/render-smoke-app.log \
 *   npx tsx scripts/ci/render-smoke.ts
 *
 * Env:
 *   SUPABASE_URL                local Supabase API URL (default http://127.0.0.1:54321)
 *   SUPABASE_SERVICE_ROLE_KEY   service role key from `supabase status` (required)
 *   SUPABASE_ANON_KEY           anon key from `supabase status` (required)
 *   APP_URL                     local app URL (default http://localhost:3000)
 *   RENDER_SMOKE_SERVER_LOG     path to the app server log to scan (optional)
 *   RENDER_SMOKE_PASSWORD       password for the fixture users (default render-smoke-password-1)
 *
 * The script refuses to run against a non-local Supabase URL or app URL.
 * Seed data is minimal and deterministic: one business per tier, one
 * contact, one web chat session, one Messenger conversation, one WhatsApp
 * conversation, one call and one text thread per business, so pages with
 * lists render list components instead of empty states.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  RENDER_SMOKE_ROUTES,
  buildSsrSessionCookies,
  findRenderErrorMarkers,
  findServerLogErrors,
  isLocalAppUrl,
  isLocalSupabaseUrl,
  type RenderSmokeRoute,
  type SsrSession
} from "./render-smoke-lib";

const SUPABASE_URL = process.env.SUPABASE_URL ?? "http://127.0.0.1:54321";
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
const ANON_KEY = process.env.SUPABASE_ANON_KEY ?? "";
const APP_URL = (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
const SERVER_LOG_PATH = process.env.RENDER_SMOKE_SERVER_LOG ?? "";
const PASSWORD = process.env.RENDER_SMOKE_PASSWORD ?? "render-smoke-password-1";

const TIERS = ["starter", "standard", "enterprise"] as const;
type Tier = (typeof TIERS)[number];

/** Deterministic fixture business ids (one per tier, so re-runs are idempotent). */
const BUSINESS_IDS: Record<Tier, string> = {
  starter: "a1a1a1a1-1111-4111-8111-111111111111",
  standard: "b2b2b2b2-2222-4222-8222-222222222222",
  enterprise: "c3c3c3c3-3333-4333-8333-333333333333"
};

const PHONES: Record<Tier, string> = {
  starter: "+15550001001",
  standard: "+15550001002",
  enterprise: "+15550001003"
};

function tierEmail(tier: Tier): string {
  return `render-smoke-${tier}@example.com`;
}

function fail(message: string): never {
  console.error(`render-smoke: ${message}`);
  process.exit(1);
}

type RouteResult = {
  route: RenderSmokeRoute;
  tier: Tier | "public";
  status: number | null;
  location: string | null;
  markers: string[];
  error: string | null;
  /** RSC payload fetch (client navigation) status, null when skipped. */
  rscStatus: number | null;
  /** RSC payload failure reason, null when the RSC fetch passed or was skipped. */
  rscError: string | null;
  passed: boolean;
};

function serviceDb(): SupabaseClient {
  return createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

function anonClient(): SupabaseClient {
  return createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

/** Delete any existing fixture user with this email, then create a fresh one. */
async function ensureAuthUser(admin: SupabaseClient, tier: Tier): Promise<void> {
  const email = tierEmail(tier);
  const { data, error } = await admin.auth.admin.listUsers({ perPage: 100 });
  if (error) throw new Error(`listUsers: ${error.message}`);
  const existing = (data?.users ?? []).find((u) => u.email?.toLowerCase() === email);
  if (existing) {
    const { error: deleteError } = await admin.auth.admin.deleteUser(existing.id);
    if (deleteError) throw new Error(`deleteUser ${email}: ${deleteError.message}`);
  }
  const { error: createError } = await admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true
  });
  if (createError) throw new Error(`createUser ${email}: ${createError.message}`);
}

/** Delete any existing fixture business for this tier, then insert a fresh one. */
async function ensureBusiness(db: SupabaseClient, tier: Tier): Promise<string> {
  const email = tierEmail(tier);
  const id = BUSINESS_IDS[tier];
  const { error: deleteError } = await db.from("businesses").delete().eq("owner_email", email);
  if (deleteError) throw new Error(`delete business ${email}: ${deleteError.message}`);
  const { error } = await db.from("businesses").insert({
    id,
    name: `Render Smoke ${tier}`,
    owner_email: email,
    tier,
    status: "online"
  });
  if (error) throw new Error(`insert business ${email}: ${error.message}`);
  return id;
}

async function seedFixtures(db: SupabaseClient, businessId: string, tier: Tier): Promise<void> {
  const phone = PHONES[tier];
  const now = new Date().toISOString();

  const { error: contactError } = await db.from("contacts").insert({
    business_id: businessId,
    customer_e164: phone,
    display_name: "Render Smoke Lead",
    tags: []
  });
  if (contactError) throw new Error(`seed contact: ${contactError.message}`);

  const sessionToken = createHash("sha256")
    .update(`render-smoke-webchat-${tier}`)
    .digest("hex");
  const { error: webchatError } = await db.from("webchat_sessions").insert({
    business_id: businessId,
    session_token_sha256: sessionToken,
    visitor_name: "Render Smoke Visitor",
    visitor_email: "visitor@example.com",
    visitor_phone: phone
  });
  if (webchatError) throw new Error(`seed webchat session: ${webchatError.message}`);

  for (const platform of ["messenger", "whatsapp"] as const) {
    const { error } = await db.from("messenger_conversations").insert({
      business_id: businessId,
      page_id: `render-smoke-${platform}-page`,
      platform,
      psid: `render-smoke-${platform}-psid`,
      display_name: `Render Smoke ${platform}`,
      contact_phone: phone
    });
    if (error) throw new Error(`seed ${platform} conversation: ${error.message}`);
  }

  const { error: callError } = await db.from("voice_call_transcripts").insert({
    business_id: businessId,
    call_control_id: `render-smoke-call-${tier}`,
    model: "gemini-2.0-flash",
    status: "completed",
    caller_e164: phone,
    summary: "Render smoke test call.",
    started_at: now,
    ended_at: now
  });
  if (callError) throw new Error(`seed call: ${callError.message}`);

  const { error: smsError } = await db.from("sms_inbound_jobs").insert({
    business_id: businessId,
    customer_e164: phone,
    payload: {
      data: { payload: { from: phone, text: "Hello, I need help with my booking" } }
    },
    status: "done"
  });
  if (smsError) throw new Error(`seed sms thread: ${smsError.message}`);
}

async function seedAll(): Promise<void> {
  const admin = serviceDb();
  const db = serviceDb();
  for (const tier of TIERS) {
    await ensureAuthUser(admin, tier);
    const businessId = await ensureBusiness(db, tier);
    await seedFixtures(db, businessId, tier);
    console.log(`render-smoke: seeded ${tier} business ${businessId}`);
  }
}

async function signIn(tier: Tier): Promise<SsrSession> {
  const anon = anonClient();
  const { data, error } = await anon.auth.signInWithPassword({
    email: tierEmail(tier),
    password: PASSWORD
  });
  if (error) throw new Error(`signIn ${tier}: ${error.message}`);
  if (!data.session) throw new Error(`signIn ${tier}: no session returned`);
  return data.session as SsrSession;
}

function cookieHeader(session: SsrSession): string {
  return buildSsrSessionCookies(session, SUPABASE_URL)
    .map((c) => `${c.name}=${encodeURIComponent(c.value)}`)
    .join("; ");
}

async function checkRoute(
  route: RenderSmokeRoute,
  tier: Tier | "public",
  cookie: string | null
): Promise<RouteResult> {
  const url = `${APP_URL}${route.path}`;
  let status: number | null = null;
  let location: string | null = null;
  let markers: string[] = [];
  let error: string | null = null;
  let rscStatus: number | null = null;
  let rscError: string | null = null;
  try {
    const res = await fetch(url, {
      redirect: "manual",
      headers: cookie ? { Cookie: cookie } : {}
    });
    status = res.status;
    location = res.headers.get("location");
    const body = await res.text();
    markers = findRenderErrorMarkers(body);

    // The HTML render can succeed while the RSC payload (what client
    // navigation fetches) fails: a function passed from a server page to a
    // client component (#2412) renders fine as SSR HTML, but React rejects
    // it when serializing the Flight payload. Fetch the RSC payload too and
    // fail the route when it errors. Only for 200s: a redirect has no
    // payload to check.
    if (status === 200) {
      try {
        const rsc = await fetch(url, {
          redirect: "manual",
          headers: {
            ...(cookie ? { Cookie: cookie } : {}),
            RSC: "1"
          }
        });
        rscStatus = rsc.status;
        const rscBody = await rsc.text();
        if (rsc.status !== 200) {
          rscError = `RSC HTTP ${rsc.status}`;
        } else {
          const rscMarkers = findRenderErrorMarkers(rscBody);
          if (rscMarkers.length > 0) rscError = `RSC markers: ${rscMarkers.join(", ")}`;
        }
      } catch (err) {
        rscError = `RSC fetch error: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  let passed: boolean;
  if (error) {
    passed = false;
  } else if (status === 200) {
    passed = markers.length === 0 && rscError === null;
  } else if (status !== null && status >= 300 && status < 400) {
    // A redirect is a pass only when it is a plan-gate redirect, never a
    // bounce back to login (that means the session was not accepted).
    passed = location !== null && !location.startsWith("/login");
  } else {
    passed = false;
  }
  return { route, tier, status, location, markers, error, rscStatus, rscError, passed };
}

/** Byte offset of the server log now, so only lines written during the check are scanned. */
function logBaseline(): number {
  if (!SERVER_LOG_PATH) return 0;
  try {
    return readFileSync(SERVER_LOG_PATH).length;
  } catch {
    return 0;
  }
}

function logErrorsSince(baseline: number): string[] {
  if (!SERVER_LOG_PATH) return [];
  try {
    const content = readFileSync(SERVER_LOG_PATH, "utf8");
    return findServerLogErrors(content.slice(baseline));
  } catch {
    return [];
  }
}

function cellFor(result: RouteResult | undefined, width: number): string {
  if (!result) return "-".padEnd(width);
  if (result.error) return "ERR".padEnd(width);
  if (result.status === 200) {
    if (result.markers.length > 0) return "200 MARKERS".padEnd(width);
    if (result.rscError !== null) return "200 RSC-ERR".padEnd(width);
    return "200".padEnd(width);
  }
  if (result.status !== null && result.status >= 300 && result.status < 400) {
    return `-> ${result.location ?? ""}`.slice(0, width - 1).padEnd(width);
  }
  return String(result.status ?? "?").padEnd(width);
}

function printTable(results: RouteResult[]): void {
  const tierWidth = 12;
  const header = `${"route".padEnd(34)}${"starter".padEnd(tierWidth)}${"standard".padEnd(tierWidth)}enterprise`;
  console.log(header);
  console.log("-".repeat(header.length));
  for (const route of RENDER_SMOKE_ROUTES) {
    if (route.public === true) {
      // Public routes are fetched once, without a session; show that one
      // result and mark the tier columns as public.
      const result = results.find((r) => r.route.path === route.path && r.tier === "public");
      console.log(
        `${route.path.padEnd(34)}${cellFor(result, tierWidth)}${"public".padEnd(tierWidth)}public`
      );
      continue;
    }
    const cells = (["starter", "standard", "enterprise"] as const).map((tier) =>
      cellFor(
        results.find((r) => r.route.path === route.path && r.tier === tier),
        tierWidth
      )
    );
    console.log(`${route.path.padEnd(34)}${cells.join("")}`);
  }
}

async function main(): Promise<void> {
  if (!isLocalSupabaseUrl(SUPABASE_URL)) {
    fail(`SUPABASE_URL must be a local URL, got ${SUPABASE_URL}`);
  }
  if (!isLocalAppUrl(APP_URL)) {
    fail(`APP_URL must be a local URL, got ${APP_URL}`);
  }
  if (!SERVICE_ROLE_KEY) fail("SUPABASE_SERVICE_ROLE_KEY is not set");
  if (!ANON_KEY) fail("SUPABASE_ANON_KEY is not set");

  const baseline = logBaseline();

  console.log("render-smoke: seeding fixtures");
  await seedAll();

  const results: RouteResult[] = [];
  for (const route of RENDER_SMOKE_ROUTES) {
    if (route.public === true) {
      results.push(await checkRoute(route, "public", null));
      continue;
    }
    for (const tier of TIERS) {
      const session = await signIn(tier);
      results.push(await checkRoute(route, tier, cookieHeader(session)));
    }
  }

  printTable(results);

  const failures = results.filter((r) => !r.passed);
  for (const failure of failures) {
    const where = `${failure.route.path} (${failure.tier})`;
    if (failure.error) {
      console.error(`render-smoke FAIL ${where}: fetch error: ${failure.error}`);
    } else if (failure.status === 200) {
      if (failure.markers.length > 0) {
        console.error(`render-smoke FAIL ${where}: error markers: ${failure.markers.join(", ")}`);
      }
      if (failure.rscError !== null) {
        console.error(`render-smoke FAIL ${where}: ${failure.rscError}`);
      }
    } else if (failure.status !== null && failure.status >= 300 && failure.status < 400) {
      console.error(`render-smoke FAIL ${where}: redirect to ${failure.location ?? "(none)"}`);
    } else {
      console.error(`render-smoke FAIL ${where}: HTTP ${failure.status ?? "(no response)"}`);
    }
  }

  const logErrors = logErrorsSince(baseline);
  if (logErrors.length > 0) {
    console.error("render-smoke FAIL server log has Error: lines from rendering:");
    for (const line of logErrors) console.error(`  ${line}`);
  }

  const passedCount = results.length - failures.length;
  console.log(
    `render-smoke: ${passedCount}/${results.length} route checks passed` +
      (logErrors.length > 0 ? `, ${logErrors.length} server-log Error: lines` : ", server log clean")
  );

  if (failures.length > 0 || logErrors.length > 0) {
    process.exit(1);
  }
}

main().catch((error: unknown) => {
  console.error(`render-smoke: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
