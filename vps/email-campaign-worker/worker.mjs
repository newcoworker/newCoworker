// Per-tenant VPS-side email campaign sender worker (SCAFFOLDING - NOT YET FUNCTIONAL).
//
// This is the initial scaffolding for the VPS email-campaign-worker service,
// created as part of the scoping PR. The full implementation (campaign
// promotion, audience snapshot, and Resend send loop ported from
// src/lib/campaigns/send.ts) is follow-up work.
//
// Design (see README.md for full details):
//   - Promotes due scheduled campaigns where business_id = BUSINESS_ID.
//   - Snapshots each promoted campaign's audience into
//     email_campaign_recipients (capped, idempotent).
//   - Drains pending recipients in bounded batches via Resend, FROM the
//     tenant's AI mailbox address, with one-click unsubscribe headers.
//   - Heartbeats to Supabase so the platform can detect a dead VPS worker
//     and fall back to the central sweep after a timeout.
//
// Env (required):
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY  (service role; bypasses RLS)
//   BUSINESS_ID                (this VPS's business; worker ONLY sends
//                               campaigns for this business_id)
//   RESEND_API_KEY             (platform Resend key; see README.md for the
//                               shared-key vs per-business-key discussion)
//
// Env (optional, with defaults):
//   EMAIL_CAMPAIGN_WORKER_POLL_MS      (default: 60000) - sweep interval;
//                                        matches the central per-minute cadence
//   EMAIL_CAMPAIGN_WORKER_BATCH        (default: 50) - sends per campaign per
//                                        pass; matches CAMPAIGN_BATCH_PER_SWEEP
//   EMAIL_CAMPAIGN_WORKER_HEARTBEAT_MS (default: 60000) - heartbeat interval
//
// Current status: SCAFFOLDING ONLY. The poll loop below demonstrates the
// query shape but does NOT promote campaigns or send mail. Full send logic
// is tracked as follow-up work in the PR description.

import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BUSINESS_ID = process.env.BUSINESS_ID;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const POLL_MS = Number(process.env.EMAIL_CAMPAIGN_WORKER_POLL_MS ?? 60000);
const BATCH = Number(process.env.EMAIL_CAMPAIGN_WORKER_BATCH ?? 50);
const HEARTBEAT_MS = Number(process.env.EMAIL_CAMPAIGN_WORKER_HEARTBEAT_MS ?? 60000);

if (!SUPABASE_URL || !SERVICE_KEY || !BUSINESS_ID || !RESEND_API_KEY) {
  console.error("Missing required env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, BUSINESS_ID, RESEND_API_KEY");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

console.log(`[email-campaign-worker] Starting for business ${BUSINESS_ID}, poll ${POLL_MS}ms, batch ${BATCH}`);
console.log("[email-campaign-worker] SCAFFOLDING ONLY: campaign sending not yet implemented. See README.md.");

// TODO (follow-up PR): Implement the full worker loop:
//   1. Heartbeat: upsert a row in email_campaign_worker_heartbeats
//      (business_id, last_seen_at) so the platform can detect dead VPS
//      workers.
//   2. Promote: select from email_campaigns where business_id = BUSINESS_ID
//      and status = 'scheduled' and send_at <= now(), order by send_at,
//      limit 20. Guarded scheduled -> sending transition is the single-writer
//      lock (same as the central sweep); only the claim winner snapshots.
//      Tier-gate: marketing automation must be allowed for the business tier,
//      else unschedule back to draft (same downgrade-safe behavior as central).
//   3. Snapshot: audience snapshot into email_campaign_recipients for each
//      newly promoted campaign (capped, idempotent; see snapshotRecipients
//      in src/lib/campaigns/send.ts). Re-snapshot a sending campaign with a
//      NULL snapshotted_at (crash between claim and snapshot).
//   4. Drain: for each sending campaign of this business, list up to BATCH
//      pending recipients, atomically claim each (pending -> sent,
//      conditional on status = 'pending'), re-check suppression, build the
//      branded HTML with tracking links and open pixel, and send via Resend.
//      Stamp the provider message id. A send failure downgrades the claim
//      (see central logic); a missing id after an accepted send must NOT
//      downgrade (the mail already went out).
//   5. Complete: a sending campaign with no pending recipients left moves to
//      'sent' with freshly derived counters via the guarded transition.
//   6. On crash: claimed-but-unsent recipients stay 'sent' without a provider
//      id (at-most-once bias is deliberate for marketing mail); pending rows
//      are picked up on the next pass. A restarted worker (or the central
//      fallback sweep) re-picks them up.
//
// For now, this scaffold just logs and sleeps, proving the container builds
// and starts correctly on a VPS.
setInterval(() => {
  console.log(`[email-campaign-worker] Heartbeat: business ${BUSINESS_ID} alive at ${new Date().toISOString()} (scaffolding, no campaigns sent)`);
}, HEARTBEAT_MS);

// Keep the process alive.
await new Promise(() => {});
