// Per-tenant VPS-side Outreach (Prospecting) worker (SCAFFOLDING - NOT YET
// FUNCTIONAL). This is the outreach-worker service: one instance per VPS,
// sending prospecting outreach ONLY for its own business.
//
// This is the initial scaffolding for the VPS outreach-worker service, created
// as part of the scoping PR. The full implementation (the four-phase pass
// ported from src/lib/outreach/sweep.ts) is follow-up work.
//
// Design (see README.md for full details):
//   - Runs the same four-phase pass as the central sweep, scoped to BUSINESS_ID:
//       1. DISCOVER (once per UTC day) Places queries from the tenant's targeting.
//       2. DRAFT probe each new prospect, find an address, compose the pitch.
//       3. SEND (auto only, inside the weekday send window, under the daily cap)
//          from the tenant's own mailbox, with the compliance footer.
//       4. FOLLOW-UP day-3 bump and day-10 last bump for prospects gone quiet.
//   - Claim scoping: every prospect query is filtered by business_id =
//     BUSINESS_ID, and the claim helpers (claimDiscoveryRun,
//     claimProspectFollowup, tryTransitionProspect) gain a business_id guard
//     so a worker can never touch another tenant's prospects.
//   - Compliance is structural, not copy: the pitch's unsubscribe link and
//     postal address are composed in code, never in owner-editable flow steps,
//     exactly as the central sweep does today. The VPS worker must preserve
//     this; it must not delegate the send to a flow step.
//   - Heartbeats to Supabase so the platform can detect a dead VPS worker
//     and fall back to the central sweep after a timeout.
//
// Env (required):
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY  (service role; bypasses RLS)
//   BUSINESS_ID                (this VPS's business; worker ONLY sends outreach
//                               for this business_id)
//
// Env (optional, with defaults):
//   OUTREACH_WORKER_TICK_MS      (default: 300000) - pass interval, matching
//                               the central sweep's 5-minute pg_cron cadence.
//                               The tick is NOT the sending pace: the
//                               per-business daily cap and weekday send window
//                               are. A frequent tick only means a business
//                               entering its window starts promptly.
//   OUTREACH_WORKER_HEARTBEAT_MS (default: 60000) - heartbeat interval
//
// Current status: SCAFFOLDING ONLY. The pass below is not implemented. Full
// outreach logic is tracked as follow-up work in the PR description.

import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BUSINESS_ID = process.env.BUSINESS_ID;
const TICK_MS = Number(process.env.OUTREACH_WORKER_TICK_MS ?? 300000);
const HEARTBEAT_MS = Number(process.env.OUTREACH_WORKER_HEARTBEAT_MS ?? 60000);

if (!SUPABASE_URL || !SERVICE_KEY || !BUSINESS_ID) {
  console.error("Missing required env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, BUSINESS_ID");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

console.log(`[outreach-worker] Starting for business ${BUSINESS_ID}, tick ${TICK_MS}ms`);
console.log("[outreach-worker] SCAFFOLDING ONLY: outreach pass not yet implemented. See README.md.");

// TODO (follow-up PR): Implement the full worker loop:
//   1. Heartbeat: upsert a row in outreach_worker_heartbeats (business_id,
//      last_seen_at) so the platform can detect dead VPS workers.
//   2. Load settings: read this business's outreach_settings row only (never
//      listActiveOutreachSettings across tenants). If Prospecting is off or
//      the tier disallows it, idle until the next tick.
//   3. DISCOVER: if no discovery run exists for this business today (UTC),
//      claim a discovery run for BUSINESS_ID and run the Places queries for
//      this tenant's targeting (queries/day per tier), filing ledger rows.
//   4. DRAFT: probe pending prospects (site probe, hours findings), find an
//      address, compose the pitch. Budget: max(DRAFT_BUDGET_MIN,
//      daily_cap * DRAFT_BUDGET_MULTIPLIER). Manual mode stops here.
//   5. SEND (auto only): if inside the weekday send window
//      (isWithinSendWindow: Mon-Fri, tenant timezone, startHour-endHour) and
//      sent-today < daily cap (countProspectsSentSince since UTC day start),
//      send from the tenant's own mailbox via its OAuth/mailbox connection,
//      with the compliance footer (unsubscribe link + postal address) composed
//      in code. Hand the prospect to the tenant's AiFlow for filing + owner
//      brief. The send must NOT move into a flow step: the footer is
//      structural and must survive owner edits to flow copy.
//   6. FOLLOW-UP: day-3 bump (no booking link, unique subject) and day-10 last
//      bump (link on when the tenant has one) for contacted prospects gone
//      quiet, capped at FOLLOWUP_BATCH, skipping already-nudged rows.
//   7. Inbound replies: scan the tenant's mailbox for outreach replies;
//      ANY reply cancels follow-ups, a real opt-out suppresses permanently.
//      (The central sweep does this via scanOutreachInboxReplies; the VPS
//      worker runs it for its own business only.)
//
// For now, this scaffold just logs and sleeps, proving the container builds
// and starts correctly on a VPS.
setInterval(() => {
  console.log(`[outreach-worker] Heartbeat: business ${BUSINESS_ID} alive at ${new Date().toISOString()} (scaffolding, no outreach sent)`);
}, HEARTBEAT_MS);

// Keep the process alive.
await new Promise(() => {});
