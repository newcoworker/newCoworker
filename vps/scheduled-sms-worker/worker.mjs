// Per-tenant VPS-side scheduled SMS worker (SCAFFOLDING - NOT YET FUNCTIONAL).
//
// This is the initial scaffolding for the VPS scheduled-sms-worker service,
// created as part of the scoping PR. The full implementation (dispatch logic
// ported from supabase/functions/_shared/scheduled_sms.ts) is follow-up work.
//
// Design (see README.md for full details):
//   - Polls Supabase for due scheduled_sms rows where business_id = BUSINESS_ID.
//   - Claims rows via claim_due_scheduled_sms RPC with business filter (to be
//     added in a migration: claim_due_scheduled_sms(p_limit, p_business_id)).
//   - Sends each claimed row through the same gate chain as the central Edge
//     Function: tier gate, CTIA opt-out, do-not-contact, per-business Telnyx
//     messaging profile, monthly SMS cap reserve, Telnyx send with idempotency
//     key scheduled_sms:<id>, outbound-log insert.
//   - Heartbeats to Supabase so the platform can detect a dead VPS worker
//     and fall back to the central worker after a timeout.
//
// Env (required):
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY  (service role; bypasses RLS)
//   BUSINESS_ID                (this VPS's business; worker ONLY claims rows
//                               for this business_id)
//
// Env (optional, with defaults):
//   SCHEDULED_SMS_WORKER_POLL_MS      (default: 60000) - poll interval, matches
//                                       the central sweep's every-minute cadence
//   SCHEDULED_SMS_WORKER_CLAIM_LIMIT  (default: 25) - rows claimed per poll batch,
//                                       matches SCHEDULED_SMS_BATCH_SIZE
//   SCHEDULED_SMS_WORKER_HEARTBEAT_MS (default: 60000) - heartbeat interval
//   TELNYX_API_KEY                   (platform key, from VPS .env)
//   TELNYX_MESSAGING_PROFILE_ID      (platform fallback profile)
//   TELNYX_SMS_FROM_E164             (platform fallback sender)
//
// Current status: SCAFFOLDING ONLY. The poll loop below demonstrates the
// claim query shape but does NOT send SMS. Full dispatch logic is tracked
// as follow-up work in the PR description.

import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BUSINESS_ID = process.env.BUSINESS_ID;
const POLL_MS = Number(process.env.SCHEDULED_SMS_WORKER_POLL_MS ?? 60000);
const CLAIM_LIMIT = Number(process.env.SCHEDULED_SMS_WORKER_CLAIM_LIMIT ?? 25);
const HEARTBEAT_MS = Number(process.env.SCHEDULED_SMS_WORKER_HEARTBEAT_MS ?? 60000);

if (!SUPABASE_URL || !SERVICE_KEY || !BUSINESS_ID) {
  console.error("Missing required env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, BUSINESS_ID");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

console.log(`[scheduled-sms-worker] Starting for business ${BUSINESS_ID}, poll ${POLL_MS}ms, claim limit ${CLAIM_LIMIT}`);
console.log("[scheduled-sms-worker] SCAFFOLDING ONLY: SMS dispatch not yet implemented. See README.md.");

// TODO (follow-up PR): Implement the full worker loop:
//   1. Heartbeat: upsert a row in scheduled_sms_worker_heartbeats
//      (business_id, last_seen_at) so the platform can detect dead VPS
//      workers and fall back to the central sweeper.
//   2. Poll: call claim_due_scheduled_sms(p_limit=CLAIM_LIMIT,
//      p_business_id=BUSINESS_ID) (requires a migration adding the
//      p_business_id filter to the RPC).
//   3. Dispatch: for each claimed row, run the gate chain ported from
//      supabase/functions/_shared/scheduled_sms.ts: tier gate, CTIA
//      opt-out, do-not-contact, per-business Telnyx settings from
//      business_telnyx_settings (platform env as fallback), SMS cap
//      reserve, Telnyx send with idempotency key scheduled_sms:<id>,
//      sms_outbound_log insert. The outbound-log check MUST be preserved:
//      a row reclaimed after a crash mid-send must reuse the prior
//      telnyx_message_id, never send twice.
//   4. On crash: rows stay 'sending' with stale claimed_at; the claim RPC
//      itself reclaims them after 10 minutes, so a restarted worker (or
//      the central fallback sweeper) re-picks them up safely.
//
// For now, this scaffold just logs and sleeps, proving the container builds
// and starts correctly on a VPS.
setInterval(() => {
  console.log(`[scheduled-sms-worker] Heartbeat: business ${BUSINESS_ID} alive at ${new Date().toISOString()} (scaffolding, no SMS claimed)`);
}, HEARTBEAT_MS);

// Keep the process alive.
await new Promise(() => {});
