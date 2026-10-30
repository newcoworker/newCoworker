// Per-tenant VPS-side AiFlow run worker (SCAFFOLDING - NOT YET FUNCTIONAL).
//
// This is the initial scaffolding for the VPS aiflow-worker service, created
// as part of the scoping PR. The full implementation (run execution logic
// ported from supabase/functions/ai-flow-worker/index.ts) is follow-up work.
//
// Design (see README.md for full details):
//   - Polls Supabase for queued ai_flow_runs where business_id = BUSINESS_ID.
//   - Claims runs via claim_ai_flow_runs RPC with business filter (to be added
//     in a migration: claim_ai_flow_runs(p_limit, p_business_id)).
//   - Executes runs using the same step logic as the central Edge Function.
//   - Heartbeats to Supabase so the platform can detect a dead VPS worker
//     and fall back to the central worker after a timeout.
//
// Env (required):
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY  (service role; bypasses RLS)
//   BUSINESS_ID                (this VPS's business; worker ONLY claims runs
//                               for this business_id)
//
// Env (optional, with defaults):
//   AIFLOW_WORKER_POLL_MS      (default: 5000) - poll interval for queued runs
//   AIFLOW_WORKER_CLAIM_LIMIT  (default: 3) - runs claimed per poll batch
//   AIFLOW_WORKER_HEARTBEAT_MS (default: 60000) - heartbeat interval
//
// Current status: SCAFFOLDING ONLY. The poll loop below demonstrates the
// claim query shape but does NOT execute runs. Full execution logic is
// tracked as follow-up work in the PR description.

import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BUSINESS_ID = process.env.BUSINESS_ID;
const POLL_MS = Number(process.env.AIFLOW_WORKER_POLL_MS ?? 5000);
const CLAIM_LIMIT = Number(process.env.AIFLOW_WORKER_CLAIM_LIMIT ?? 3);
const HEARTBEAT_MS = Number(process.env.AIFLOW_WORKER_HEARTBEAT_MS ?? 60000);

if (!SUPABASE_URL || !SERVICE_KEY || !BUSINESS_ID) {
  console.error("Missing required env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, BUSINESS_ID");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

console.log(`[aiflow-worker] Starting for business ${BUSINESS_ID}, poll ${POLL_MS}ms, claim limit ${CLAIM_LIMIT}`);
console.log("[aiflow-worker] SCAFFOLDING ONLY: run execution not yet implemented. See README.md.");

// TODO (follow-up PR): Implement the full worker loop:
//   1. Heartbeat: upsert a row in aiflow_worker_heartbeats (business_id, last_seen_at)
//      so the platform can detect dead VPS workers.
//   2. Poll: call claim_ai_flow_runs(p_limit=CLAIM_LIMIT, p_business_id=BUSINESS_ID)
//      (requires a migration adding p_business_id filter to the RPC).
//   3. Execute: for each claimed run, run the step execution logic ported from
//      supabase/functions/ai-flow-worker/index.ts (or call a shared execution
//      module). This is the bulk of the work: ~15k lines of step handlers.
//   4. On crash: runs stay 'running' with stale claimed_at; the central
//      reclaim_stale_ai_flow_runs RPC flips them back to 'queued' after 15 min,
//      so a restarted worker (or the central fallback worker) re-picks them up.
//
// For now, this scaffold just logs and sleeps, proving the container builds
// and starts correctly on a VPS.
setInterval(() => {
  console.log(`[aiflow-worker] Heartbeat: business ${BUSINESS_ID} alive at ${new Date().toISOString()} (scaffolding, no runs claimed)`);
}, HEARTBEAT_MS);

// Keep the process alive.
await new Promise(() => {});
