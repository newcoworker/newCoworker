// Per-tenant VPS-side Messenger reply worker (SCAFFOLDING - NOT YET FUNCTIONAL).
//
// This is the initial scaffolding for the VPS messenger-worker service, created
// as part of the scoping PR. The full implementation (job processing logic
// ported from src/lib/messenger/worker.ts) is follow-up work.
//
// Design (see README.md for full details):
//   - Polls Supabase for queued messenger_jobs where business_id = BUSINESS_ID.
//   - Claims jobs via claim_messenger_job RPC with business filter (to be added
//     in a migration: claim_messenger_job(p_worker_id, p_business_id)).
//   - Processes each claimed job exactly like the central worker does today:
//     load conversation + transcript window, gate on Meta's 24-hour standard
//     messaging window, run the Gemini turn, send via the Messenger Send API
//     (page token), then commit atomically.
//   - Heartbeats to Supabase so the platform can detect a dead VPS worker
//     and fall back to the central worker after a timeout.
//
// Env (required):
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY  (service role; bypasses RLS)
//   BUSINESS_ID                (this VPS's business; worker ONLY claims jobs
//                               for this business_id)
//
// Env (optional, with defaults):
//   MESSENGER_WORKER_POLL_MS      (default: 5000) - poll interval for queued jobs.
//                                   Messenger replies are real-time, so this
//                                   stays short. It replaces the central
//                                   webhook inline kick for migrated tenants.
//   MESSENGER_WORKER_BATCH_LIMIT  (default: 8) - jobs claimed per poll batch,
//                                   matching MESSENGER_WORKER_BATCH_LIMIT.
//   MESSENGER_WORKER_HEARTBEAT_MS (default: 60000) - heartbeat interval
//
// Current status: SCAFFOLDING ONLY. The poll loop below demonstrates the
// claim query shape but does NOT process jobs. Full processing logic is
// tracked as follow-up work in the PR description.

import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BUSINESS_ID = process.env.BUSINESS_ID;
const POLL_MS = Number(process.env.MESSENGER_WORKER_POLL_MS ?? 5000);
const BATCH_LIMIT = Number(process.env.MESSENGER_WORKER_BATCH_LIMIT ?? 8);
const HEARTBEAT_MS = Number(process.env.MESSENGER_WORKER_HEARTBEAT_MS ?? 60000);

if (!SUPABASE_URL || !SERVICE_KEY || !BUSINESS_ID) {
  console.error("Missing required env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, BUSINESS_ID");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

console.log(`[messenger-worker] Starting for business ${BUSINESS_ID}, poll ${POLL_MS}ms, batch limit ${BATCH_LIMIT}`);
console.log("[messenger-worker] SCAFFOLDING ONLY: job processing not yet implemented. See README.md.");

// TODO (follow-up PR): Implement the full worker loop:
//   1. Heartbeat: upsert a row in messenger_worker_heartbeats (business_id,
//      last_seen_at) so the platform can detect dead VPS workers.
//   2. Reclaim: call the stale-job reclaim (same logic as
//      reclaimStaleMessengerJobs) so jobs left 'processing' by a crashed
//      worker return to 'queued'.
//   3. Poll: call claim_messenger_job(p_worker_id, p_business_id=BUSINESS_ID)
//      in a loop up to BATCH_LIMIT (requires a migration adding the
//      p_business_id filter to the RPC). The RPC must keep its existing
//      guards: attempts < 3, no 'processing' job on the same conversation,
//      FOR UPDATE SKIP LOCKED on job + conversation rows.
//   4. Process: for each claimed job, run the pipeline ported from
//      src/lib/messenger/worker.ts: load conversation + transcript window,
//      gate on messengerWindowOpen (24h window), tier gate, Gemini turn
//      (runMessengerGeminiTurn), Send API via the page token resolved from
//      meta_connections, then atomic commit (messenger_job_complete RPC,
//      which supersedes queued siblings the reply covered).
//   5. On crash: jobs stay 'processing' with stale claimed_at; the reclaim
//      step (or the central fallback worker) requeues them, and the
//      complete RPC's idempotent replay plus superseded-sibling logic keep
//      a retried turn from double-writing the transcript.
//
// For now, this scaffold just logs and sleeps, proving the container builds
// and starts correctly on a VPS.
setInterval(() => {
  console.log(`[messenger-worker] Heartbeat: business ${BUSINESS_ID} alive at ${new Date().toISOString()} (scaffolding, no jobs claimed)`);
}, HEARTBEAT_MS);

// Keep the process alive.
await new Promise(() => {});
