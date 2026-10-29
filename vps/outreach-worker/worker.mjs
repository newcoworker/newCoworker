/*
 * SCOPING SKELETON DESIGN (merged #2133, preserved here as documentation).
 * The Phase 1 runtime below supersedes the scaffolding loop: it evaluates
 * pacing gates instead of requiring a Supabase client, so a Phase 1 worker
 * ticks with only BUSINESS_ID set. The Supabase client, heartbeat upserts,
 * and the four-phase pass are later-phase work (see EXECUTION_PORT_PLAN.md),
 * not deleted design. Original scoping notes follow, verbatim in substance:
 *
 * Per-tenant VPS-side Outreach (Prospecting) worker (SCAFFOLDING - NOT YET
 * FUNCTIONAL). This is the outreach-worker service: one instance per VPS,
 * sending prospecting outreach ONLY for its own business.
 *
 * This is the initial scaffolding for the VPS outreach-worker service, created
 * as part of the scoping PR. The full implementation (the four-phase pass
 * ported from src/lib/outreach/sweep.ts) is follow-up work.
 *
 * Design (see README.md for full details):
 *   - Runs the same four-phase pass as the central sweep, scoped to BUSINESS_ID:
 *       1. DISCOVER (once per UTC day) Places queries from the tenant's targeting.
 *       2. DRAFT probe each new prospect, find an address, compose the pitch.
 *       3. SEND (auto only, inside the weekday send window, under the daily cap)
 *          from the tenant's own mailbox, with the compliance footer.
 *       4. FOLLOW-UP day-3 bump and day-10 last bump for prospects gone quiet.
 *   - Claim scoping: every prospect query is filtered by business_id =
 *     BUSINESS_ID, and the claim helpers (claimDiscoveryRun,
 *     claimProspectFollowup, tryTransitionProspect) gain a business_id guard
 *     so a worker can never touch another tenant's prospects.
 *   - Compliance is structural, not copy: the pitch's unsubscribe link and
 *     postal address are composed in code, never in owner-editable flow steps,
 *     exactly as the central sweep does today. The VPS worker must preserve
 *     this; it must not delegate the send to a flow step.
 *   - Heartbeats to Supabase so the platform can detect a dead VPS worker
 *     and fall back to the central sweep after a timeout.
 *
 * Env (required):
 *   SUPABASE_URL
 *   SUPABASE_SERVICE_ROLE_KEY  (service role; bypasses RLS)
 *   BUSINESS_ID                (this VPS's business; worker ONLY sends outreach
 *                               for this business_id)
 *
 * Env (optional, with defaults):
 *   OUTREACH_WORKER_TICK_MS      (default: 300000) - pass interval, matching
 *                               the central sweep's 5-minute pg_cron cadence.
 *                               The tick is NOT the sending pace: the
 *                               per-business daily cap and weekday send window
 *                               are. A frequent tick only means a business
 *                               entering its window starts promptly.
 *   OUTREACH_WORKER_HEARTBEAT_MS (default: 60000) - heartbeat interval
 *
 * Current status: SCAFFOLDING ONLY. The pass below is not implemented. Full
 * outreach logic is tracked as follow-up work in the PR description.
 */

/**
 * Per-tenant outreach-worker (skeleton, Phase 1).
 *
 * The outreach-worker runs on a tenant's own VPS and will eventually own that
 * tenant's Prospecting sweep: discover, draft, send, follow-up. Phase 1 does
 * NOT send anything. Each tick it evaluates the pacing gates (src/gates.mjs)
 * against the tenant's configured window and cap and logs the decision, so
 * the deployment, logging, and gate behavior can be verified against the
 * central sweep before any send path is wired in.
 *
 * Marker for the fleet redeploy codeMarker check: outreach-worker.
 *
 * Environment (written to the VPS .env by vps/scripts/deploy-client.sh):
 *   BUSINESS_ID              (required) the tenant this worker serves
 *   SEND_WINDOW_START_HOUR   (default 9)  tenant's outreach window, local hour
 *   SEND_WINDOW_END_HOUR     (default 17)
 *   BUSINESS_TIMEZONE        (default UTC) IANA zone, e.g. America/Phoenix
 *   DAILY_CAP                (default 12) tenant's daily send cap
 *   OUTREACH_MODE            (default manual) auto | manual | off
 *   TICK_MS                  (default 300000) 5 minutes, matching pg_cron
 *
 * Phase 1 reads no database and holds no secrets. Later phases add the
 * Supabase service client (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY) and the
 * send path; see EXECUTION_PORT_PLAN.md.
 */

import { outboundGate, utcDayStartIso } from "./src/gates.mjs";

const BUSINESS_ID = (process.env.BUSINESS_ID ?? "").trim();
const TICK_MS = Number(process.env.TICK_MS ?? 300000) || 300000;

const settings = {
  mode: (process.env.OUTREACH_MODE ?? "manual").trim() || "manual",
  timeZone: (process.env.BUSINESS_TIMEZONE ?? "UTC").trim() || "UTC",
  sendWindowStartHour: Number(process.env.SEND_WINDOW_START_HOUR ?? 9) || 9,
  sendWindowEndHour: Number(process.env.SEND_WINDOW_END_HOUR ?? 17) || 17,
  dailyCap: Number(process.env.DAILY_CAP ?? 12) || 12
};

const log = (event, fields = {}) => {
  console.log(JSON.stringify({ ts: new Date().toISOString(), service: "outreach-worker", businessId: BUSINESS_ID || null, event, ...fields }));
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function tick() {
  const now = new Date();
  // Phase 1 has no database, so sent/nudged counts are zero: the gate can
  // only demonstrate the mode and window decisions, not the cap decision.
  // Later phases replace these with countProspectsSentSince /
  // countProspectsNudgedSince for this BUSINESS_ID.
  const decision = outboundGate({
    mode: settings.mode,
    now,
    timeZone: settings.timeZone,
    sendWindowStartHour: settings.sendWindowStartHour,
    sendWindowEndHour: settings.sendWindowEndHour,
    dailyCap: settings.dailyCap,
    sentToday: 0,
    nudgedToday: 0
  });
  log("tick", {
    dayStart: utcDayStartIso(now),
    mode: settings.mode,
    timeZone: settings.timeZone,
    gate: decision.ok ? "open" : decision.reason,
    ...(decision.allowance !== undefined ? { allowance: decision.allowance } : {}),
    sendsEnabled: false,
    note: "Phase 1 skeleton: gates evaluated, no sends, no database reads."
  });
}

async function main() {
  if (!BUSINESS_ID) {
    log("misconfigured", { error: "BUSINESS_ID is not set; refusing to run unscoped." });
    process.exit(1);
  }
  log("start", { tickMs: TICK_MS, ...settings });
  for (;;) {
    try {
      await tick();
    } catch (err) {
      log("tick_error", { error: err instanceof Error ? err.message : String(err) });
    }
    await sleep(TICK_MS);
  }
}

process.on("SIGTERM", () => {
  log("shutdown", {});
  process.exit(0);
});

main().catch((err) => {
  console.error(JSON.stringify({ service: "outreach-worker", event: "fatal", error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
