// Per-tenant VPS-side social post worker (SCAFFOLDING, NOT YET FUNCTIONAL).
//
// This is the initial scaffolding for the VPS social-post-worker service,
// created as part of the scoping PR. The full implementation (publishing
// logic ported from src/lib/social/publish.ts) is follow-up work.
//
// Design (see README.md for full details):
//   - Polls Supabase for due social_posts where business_id = BUSINESS_ID,
//     status = 'scheduled', and publish_at <= now.
//   - Claims each due post (status -> 'publishing', or via a claim RPC)
//     so a restarted worker or the central fallback never double-publishes.
//   - Publishes each post through the Meta Graph API using the business's
//     meta_connections page token, decrypted with the same AES-256-GCM
//     scheme as src/lib/integrations/secrets.ts.
//   - Heartbeats to Supabase so the platform can detect a dead VPS worker
//     and fall back to the central sweep after a timeout.
//
// Env (required):
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY  (service role; bypasses RLS)
//   BUSINESS_ID                (this VPS's business; worker ONLY publishes
//                               posts for this business_id)
//
// Env (optional, with defaults):
//   SOCIAL_POST_WORKER_POLL_MS      (default: 60000) - poll interval.
//     The central sweep runs per minute; the VPS worker matches that
//     cadence so publishAt times are honored within a minute.
//   SOCIAL_POST_WORKER_BATCH_LIMIT  (default: 10) - due posts claimed per poll
//   SOCIAL_POST_WORKER_HEARTBEAT_MS (default: 60000) - heartbeat interval
//   INTEGRATIONS_ENCRYPTION_KEY     (optional) - if unset, decryption falls
//     back to SUPABASE_SERVICE_ROLE_KEY, same as the central code.
//
// Current status: SCAFFOLDING ONLY. The poll loop below demonstrates the
// claim query shape but does NOT publish posts. Full publishing logic is
// tracked as follow-up work in the PR description.

import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BUSINESS_ID = process.env.BUSINESS_ID;
const POLL_MS = Number(process.env.SOCIAL_POST_WORKER_POLL_MS ?? 60000);
const BATCH_LIMIT = Number(process.env.SOCIAL_POST_WORKER_BATCH_LIMIT ?? 10);
const HEARTBEAT_MS = Number(process.env.SOCIAL_POST_WORKER_HEARTBEAT_MS ?? 60000);

if (!SUPABASE_URL || !SERVICE_KEY || !BUSINESS_ID) {
  console.error("Missing required env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, BUSINESS_ID");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

console.log(`[social-post-worker] Starting for business ${BUSINESS_ID}, poll ${POLL_MS}ms, batch limit ${BATCH_LIMIT}`);
console.log("[social-post-worker] SCAFFOLDING ONLY: publishing not yet implemented. See README.md.");

// TODO (follow-up PR): Implement the full worker loop:
//   1. Heartbeat: upsert a row in social_post_worker_heartbeats
//      (business_id, last_seen_at) so the platform can detect dead VPS
//      workers and fall back to the central sweep.
//   2. Poll: select due social_posts where business_id = BUSINESS_ID,
//      status = 'scheduled', publish_at <= now(), ordered by publish_at,
//      limited to BATCH_LIMIT. Claim each (status -> 'publishing') in the
//      same transaction, or via a claim_social_posts RPC (recommended:
//      atomic claim prevents double-publish on restart).
//   3. Gate: respect the Facebook and Instagram publish switches, both
//      global (blog_settings: facebook_page_publish_enabled,
//      instagram_page_publish_enabled) and per-business
//      (businesses.facebook_publish_enabled, instagram_publish_enabled).
//      A post for a disabled platform stays 'scheduled', never fails.
//   4. Publish: for each claimed post, run the platform publish path
//      ported from src/lib/social/publish.ts:
//        Instagram: create media container -> poll container status ->
//          publish media -> record ig_post_id / permalink.
//        Facebook: publish photo to the Page via the page token ->
//          record fb_post_id.
//      On success: status -> 'published'. On failure: record the error,
//      status -> 'failed' (or back to 'scheduled' for retryable errors,
//      matching the central sweep's retry/stale rules).
//   5. Meta tokens: load meta_connections for BUSINESS_ID, decrypt
//      page_token_encrypted with decryptIntegrationSecret semantics
//      (AES-256-GCM, key = INTEGRATIONS_ENCRYPTION_KEY or the service
//      role key fallback). Verify pages_manage_posts (Facebook) /
//      instagram content publish permission before publishing, same as
//      the central pageTokenGrantsPermission check.
//   6. On crash: posts stuck in 'publishing' are reclaimed by the
//      central fallback (or a reclaim RPC) after a staleness window,
//      so a restarted worker re-picks them up. No post is lost, and
//      the claim step prevents double-publish.
//
// For now, this scaffold just logs and sleeps, proving the container builds
// and starts correctly on a VPS.
setInterval(() => {
  console.log(`[social-post-worker] Heartbeat: business ${BUSINESS_ID} alive at ${new Date().toISOString()} (scaffolding, no posts claimed)`);
}, HEARTBEAT_MS);

// Keep the process alive.
await new Promise(() => {});
