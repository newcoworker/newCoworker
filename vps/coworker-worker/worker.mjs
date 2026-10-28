// Per-tenant VPS-side coworker reply worker (SCAFFOLDING - NOT YET FUNCTIONAL).
//
// This is the initial scaffolding for the VPS coworker-worker service, created
// as part of the scoping PR. The full implementation (channel adapters + Gemini
// reply turn ported from src/lib/coworker-channels/) is follow-up work.
//
// Design (see README.md for full details):
//   - Polls Supabase for queued coworker_jobs where business_id = BUSINESS_ID.
//   - Claims jobs via claim_coworker_job RPC with business filter (to be added
//     in a migration: claim_coworker_job(p_worker_id, p_business_id)).
//   - Hands each claimed job to its channel's adapter (Slack, Telegram, etc.)
//     for the Gemini reply turn + provider send.
//   - Heartbeats to Supabase so the platform can detect a dead VPS worker
//     and fall back to the central worker after a short timeout (chat is
//     latency-sensitive, so the fallback threshold is tighter than AiFlow's).
//
// Env (required):
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY  (service role; bypasses RLS)
//   BUSINESS_ID                (this VPS's business; worker ONLY claims jobs
//                               for this business_id)
//
// Env (optional, with defaults):
//   COWORKER_WORKER_POLL_MS      (default: 2000) - poll interval for queued
//     jobs. SHORT on purpose: the webhook inline kick that wakes the central
//     worker cannot reach a VPS worker (no HTTP endpoint), so polling IS the
//     wake mechanism and the interval is the reply-latency floor.
//   COWORKER_WORKER_MAX_JOBS     (default: 8) - jobs claimed per pass,
//     matching the central worker's MAX_JOBS_PER_RUN.
//   COWORKER_WORKER_HEARTBEAT_MS (default: 30000) - heartbeat interval.
//     Tighter than AiFlow's 60s because a dead chat worker costs replies
//     within minutes, not hours.
//
// Current status: SCAFFOLDING ONLY. The poll loop below demonstrates the
// claim query shape but does NOT execute reply turns. Full adapter + turn
// logic is tracked as follow-up work in the PR description.
//
// NOTE: This service is distinct from vps/chat-worker. chat-worker is the
// Rowboat-based chat agent tooling (availability-guard, email-tool,
// graph-db-build, memory-capture). coworker-worker is the reply-queue drain
// for coworker_jobs (channel adapters + Gemini turn + provider send).

import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BUSINESS_ID = process.env.BUSINESS_ID;
const POLL_MS = Number(process.env.COWORKER_WORKER_POLL_MS ?? 2000);
const MAX_JOBS = Number(process.env.COWORKER_WORKER_MAX_JOBS ?? 8);
const HEARTBEAT_MS = Number(process.env.COWORKER_WORKER_HEARTBEAT_MS ?? 30000);

if (!SUPABASE_URL || !SERVICE_KEY || !BUSINESS_ID) {
  console.error("Missing required env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, BUSINESS_ID");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

console.log(`[coworker-worker] Starting for business ${BUSINESS_ID}, poll ${POLL_MS}ms, max jobs/pass ${MAX_JOBS}`);
console.log("[coworker-worker] SCAFFOLDING ONLY: reply execution not yet implemented. See README.md.");

// TODO (follow-up PR): Implement the full worker loop:
//   1. Heartbeat: upsert a row in coworker_worker_heartbeats
//      (business_id, last_seen_at) so the platform can detect dead VPS
//      workers. Interval is HEARTBEAT_MS (30s default, tighter than AiFlow).
//   2. Stale reclaim: call coworker_jobs_reclaim_stale scoped to this
//      business (requires a business filter on the reclaim RPC, or the
//      central sweeper keeps owning reclaim for all tenants).
//   3. Poll: call claim_coworker_job(p_worker_id, p_business_id=BUSINESS_ID)
//      up to MAX_JOBS times per pass (requires a migration adding
//      p_business_id filter to the RPC). The RPC already serializes per
//      conversation and orders by age; scoping to one business preserves
//      per-conversation ordering within that business.
//   4. Execute: for each claimed job, run the channel adapter's runJob()
//      ported from src/lib/coworker-channels/ (adapter registry + Gemini
//      inline engine + provider SDKs). On adapter crash, call the fail path
//      (terminal for unknown_channel, retryable otherwise), mirroring
//      processCoworkerJobs in src/lib/coworker-channels/worker.ts.
//   5. On crash: jobs stay 'processing' with stale claimed_at; the reclaim
//      RPC flips them back to 'queued' (attempts < 3), so a restarted worker
//      (or the central fallback worker) re-picks them up.
//
// For now, this scaffold just logs and sleeps, proving the container builds
// and starts correctly on a VPS.
setInterval(() => {
  console.log(`[coworker-worker] Heartbeat: business ${BUSINESS_ID} alive at ${new Date().toISOString()} (scaffolding, no jobs claimed)`);
}, HEARTBEAT_MS);

// Keep the process alive.
await new Promise(() => {});
