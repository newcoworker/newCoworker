# Per-tenant social post worker (VPS service)

## Problem

The central per-minute sweep publishes scheduled Instagram and Facebook posts
for all businesses from one shared queue:

```
pg_cron -> Edge Function (social-post-sweep)
  -> Next.js internal route (/api/internal/social-post-sweep)
  -> processSocialPostSweep() in src/lib/social/publish.ts
  -> publishes due social_posts rows for ANY business
```

One tenant's bulk scheduled posts (for example, 100 posts queued for a campaign
launch) are processed by the same central sweep as every other tenant's posts.
At 100+ tenants, a bulk publisher can delay other businesses' posts past their
scheduled publishAt times, and a slow Meta Graph API call for one tenant blocks
the sweep for everyone behind it.

This service eliminates the shared queue: each tenant's VPS runs its own worker
that publishes ONLY that tenant's posts. This follows the same pattern as the
AiFlow VPS worker (PR #2131).

## Architecture

### Current (central sweep)

```
Central sweep (per minute)
  -> select due social_posts (all businesses, ordered by publishAt)
  -> publish each through the Meta Graph API
```

One sweep, one queue, all tenants. A bulk publisher from tenant A delays
tenants B, C, D.

### Proposed (per-tenant VPS workers)

```
Tenant A VPS (social-post-worker container)
  -> select due social_posts where business_id = A
  -> publish A's posts

Tenant B VPS (social-post-worker container)
  -> select due social_posts where business_id = B
  -> publish B's posts

... (one worker per VPS, one VPS per business)
```

No shared queue. No cross-tenant delay. Adding a tenant adds a VPS with its
own worker capacity; central load does not grow.

## Claim scoping

The worker only touches its own business's rows. Two options, in order of
preference:

**Option A (recommended): a claim RPC, mirroring claim_ai_flow_runs.**

```sql
create or replace function public.claim_social_posts(
  p_business_id uuid,
  p_limit int default 10
)
-- Atomically flips due rows for this business from 'scheduled' to
-- 'publishing' and returns them:
--   where business_id = p_business_id
--     and status = 'scheduled'
--     and publish_at <= now()
--   order by publish_at
--   limit p_limit
--   for update skip locked
```

Atomic claim is what prevents double-publish: if the worker crashes after
claiming but before publishing, the rows sit in 'publishing' until the reclaim
window (see Fallback) flips them back to 'scheduled'. No second worker can
claim the same rows while they are 'publishing'.

**Option B: direct update + select.** The worker updates due rows to
'publishing' with a `where business_id and status = 'scheduled'` guard and
then selects the rows it just claimed. This works but is two round trips and
relies on the status guard for atomicity. The RPC is cleaner and matches the
AiFlow pattern.

The central sweep, during migration, must EXCLUDE tenants with active VPS
workers (see Migration path). It keeps handling tenants that have not
migrated, plus any tenant whose VPS worker is dead (see Fallback).

## Meta Graph API token handling

This is the one design point where social publishing differs from AiFlow.
AiFlow runs mostly call platform services with the service role key. Social
publishing needs the tenant's Meta Page token, which is stored encrypted.

### How tokens are stored today

`meta_connections` holds `page_token_encrypted` and `user_token_encrypted`,
AES-256-GCM encrypted with the scheme in `src/lib/integrations/secrets.ts`.
The decryption key is `INTEGRATIONS_ENCRYPTION_KEY`, falling back to
`SUPABASE_SERVICE_ROLE_KEY` when the dedicated key is not set.

### Recommended approach: decrypt on the VPS

The VPS worker already holds `SUPABASE_SERVICE_ROLE_KEY` (same trust model as
chat-worker and aiflow-worker). If `INTEGRATIONS_ENCRYPTION_KEY` is set as a
separate platform secret, the VPS `.env` also gets that key at provision time
(written by `deploy-client.sh`, same as the other secrets). The worker then:

1. Loads `meta_connections` for its own `BUSINESS_ID` via the service role
   client (bypasses RLS, same as central).
2. Decrypts `page_token_encrypted` with the same AES-256-GCM scheme
   (ported to the worker's Node runtime; `node:crypto` provides it).
3. Verifies the token grants the needed permission before publishing
   (`pages_manage_posts` for Facebook, Instagram content publishing for
   Instagram), same as the central `pageTokenGrantsPermission` check.
   A token that fails the permission check leaves the post 'scheduled'
   (not failed), matching central behavior.
4. Publishes through the Graph API: Instagram media container creation,
   container status polling, media publish; Facebook Page photo publish.

### Alternative considered and rejected: central token broker

The VPS worker could call a central Next.js endpoint that decrypts the token
and returns it. This keeps the encryption key off the VPS, but it adds a
central hop to every publish (defeating part of the isolation goal) and the
token still transits the network to the VPS. The VPS is already a trusted
tenant environment holding the service role key, so decrypting on the VPS
matches the existing trust model. If per-tenant scoped keys are introduced
later, this decision should be revisited.

### Token invalidation

If Meta invalidates a Page token, the worker marks the connection
(`token_invalid_at`) and leaves posts 'scheduled', same as central. Re-auth
happens in HQ (OAuth flow), not on the VPS.

## Scheduling: per-minute poll vs event-driven

**Per-minute poll (recommended for Phase 1).** The central sweep runs per
minute, and post authors expect publishAt honored within about a minute. The
VPS worker polls on the same 60s cadence. This is simple, matches existing
expectations, and a missed poll (worker restart) just delays posts by one
minute.

**Event-driven (future optimization).** A Postgres trigger or Supabase
Realtime notification on `social_posts` insert/update could wake the worker
immediately when a post becomes due. This saves idle polls but adds moving
parts (a listener process, reconnect logic). Not needed for the isolation
goal; revisit if poll load becomes measurable at 100+ tenants.

Note: the worker polls only its own business's rows, so poll cost is
proportional to that tenant's scheduled posts, not the whole fleet.

## Publish switches: Facebook and Instagram gates

The central sweep has two layers of gates, and the VPS worker must honor both:

1. **Global switches** (one `blog_settings` row):
   - `facebook_page_publish_enabled` (default true after the Oct 2026 fix;
     see note below)
   - `instagram_page_publish_enabled` (default true; absent means on)
2. **Per-business switches** (`businesses` row):
   - `facebook_publish_enabled`
   - `instagram_publish_enabled`

A post for a disabled platform stays 'scheduled' and is never failed. The
VPS worker reads both layers on each poll (cheap indexed reads) so a switch
flip in HQ takes effect within one poll interval.

### Note: Facebook publishing switch and overdue posts (Oct 2026)

In Oct 2026, Facebook publishing was found to be globally off because the
`facebook_page_publish_enabled` column did not exist in production and the
code defaulted to false, leaving 18 Facebook posts waiting (9 past their
posting time). PR #2087 was created to add the column defaulting to true but
was closed unmerged; the permission `pages_manage_posts` was separately
verified as granted. Any migration that moves publishing to VPS workers must
carry over the current switch state: if the global Facebook switch is off at
migration time for a tenant, its Facebook posts must stay 'scheduled' on the
VPS worker too, not suddenly publish. The migration checklist (Phase 2) must
include: record each tenant's effective Facebook and Instagram switch state
before cutover, and verify the VPS worker reads the same values.

Also, a tenant with overdue posts at cutover (posts whose publishAt passed
while the switch was off) must not get a blast of all overdue posts at once
when its VPS worker starts. The worker publishes due posts oldest-first up to
the batch limit per poll, which naturally paces a backlog across polls. For
large backlogs, HQ should drop or reschedule overdue posts before cutover,
same as the Oct 2026 decision for the central sweep.

## Authentication

Same as chat-worker and aiflow-worker:

- `SUPABASE_URL` - central Supabase project URL
- `SUPABASE_SERVICE_ROLE_KEY` - service role key (bypasses RLS)
- `BUSINESS_ID` - this VPS's business; the worker ONLY publishes posts for
  this ID
- `INTEGRATIONS_ENCRYPTION_KEY` (optional) - only needed if set separately
  from the service role key; otherwise the worker uses the service role key
  fallback, matching central code

The service role key is written to the VPS `.env` by `deploy-client.sh` at
provision time. It is NOT per-tenant scoped: the worker could theoretically
query another tenant's posts, but it never does (BUSINESS_ID is fixed at
deploy time). Per-tenant scoped keys are a future hardening step, same as for
the other VPS workers.

## Deployment

Follows the existing fleet redeploy pattern:

1. **Service spec** in `src/lib/vps/vps-service-redeploy.ts`:
   ```ts
   "social-post-worker": {
     key: "social-post-worker",
     sourceDir: "vps/social-post-worker",
     destDir: "/opt/social-post-worker",
     container: "social-post-worker",
     // No healthPort: background worker, health via heartbeat rows
   }
   ```

2. **Redeploy route** in
   `src/app/api/admin/vps/[businessId]/redeploy-social-post-worker/route.ts`:
   ```ts
   return handleServiceRedeploy(request, ctx, serviceSpec("social-post-worker"));
   ```

3. **Fleet page** (`/admin/fleet`) already lists all tenants with active VPSs;
   the social-post-worker redeploy endpoint is called per-tenant like the
   other services (voice-bridge, chat-worker, aiflow-render, aiflow-worker).

4. **Provisioning** (`vps/scripts/deploy-client.sh`): add social-post-worker
   to the set of containers deployed for new tenants. All tiers get the
   worker: it is lightweight (256m mem limit, polling loop plus HTTP client),
   unlike aiflow-render which needs 1536m and is skipped on kvm1.

## Fallback strategy: what if a tenant's VPS is down?

If a tenant's VPS goes down, its posts stall (they do not block others, but
they do not publish). Mitigations, in order of implementation:

1. **Heartbeat plus central fallback (recommended):** The VPS worker upserts
   a heartbeat row (`social_post_worker_heartbeats`: business_id,
   last_seen_at) every 60s. A central sweeper (cron, or the existing central
   sweep itself) checks for tenants whose heartbeat is stale (>5 min) AND
   who have due posts. For those tenants, the central sweep temporarily
   publishes their due posts until the VPS worker resumes heartbeating.
   This is a safety net, not the primary path.

2. **Alerting:** When a heartbeat goes stale, emit an admin alert (same
   channel as VPS health alerts) so ops knows the tenant's worker is down.

3. **Reclaim:** Posts claimed by a dead VPS worker sit in 'publishing' with
   a stale claim timestamp. A reclaim step (RPC or central sweep logic)
   flips them back to 'scheduled' after a staleness window (15 min,
   matching the AiFlow reclaim window), so a restarted worker (or the
   central fallback) re-picks them up. No posts are lost, and the atomic
   claim prevents double-publish.

## Migration path (coexistence with central sweep)

Gradual rollout, no big-bang cutover:

1. **Phase 1 (this PR):** Scaffolding plus design. VPS worker container builds
   and starts, but does NOT claim or publish posts (scaffold logs heartbeats
   only). Central sweep continues to handle all tenants.

2. **Phase 2:** Implement publishing in the VPS worker (port the publish
   paths from `src/lib/social/publish.ts`: Instagram container flow and
   Facebook Page photo publish, plus the permission checks and the switch
   gates). Add the claim RPC and the heartbeat table (migrations via
   `scripts/new-migration.sh`, per repo rules). Add central sweep exclusion:
   tenants with a fresh VPS worker heartbeat are skipped by the central
   sweep (add a `vps_worker_active` flag on businesses, or check heartbeat
   freshness in the central sweep query). Deploy to ONE opt-in tenant (for
   example, HQ itself). Verify end to end: posts publish correctly from the
   VPS, no duplicates, no drops, switch flips respected. Record the
   tenant's switch state before cutover (see the Oct 2026 note above).

3. **Phase 3:** Roll out tier by tier (Enterprise, then Standard, then
   Starter), watching heartbeat staleness and central fallback activations.

4. **Phase 4:** After 2 weeks stable, the central sweep becomes fallback
   only (it handles tenants with stale heartbeats, nothing else). Retiring
   it entirely is optional; keeping it as the fallback is cheap.

## Resource sizing

The worker is lightweight (polling loop plus HTTP client, 256m cap).
Publishing cost is dominated by Meta Graph API calls and image uploads, not
local compute. Starter (kvm1, 4GB) can run it alongside voice-bridge,
chat-worker, and aiflow-worker. Key scaling property: adding tenants adds
VPS capacity linearly; central Supabase load grows only with post count, not
worker contention.

## What is NOT in this PR

- The claim RPC migration (follow-up, via `scripts/new-migration.sh`)
- The heartbeat table migration (follow-up, via `scripts/new-migration.sh`)
- The publishing logic port from `src/lib/social/publish.ts` (the bulk of
  the work; Instagram container flow, Facebook Page photo publish,
  permission checks, retry and stale rules)
- Central sweep exclusion for migrated tenants
- Deploy script integration (`vps/scripts/deploy-client.sh`)
- E2E test on a staging VPS before Phase 2 rollout
- Blog publish sweep (`blog-publish-sweep`): it creates social_posts rows
  from blog posts. It stays central for now; it only enqueues posts, it does
  not publish them, so it does not have the same starvation profile. Revisit
  if blog publishing itself becomes a bottleneck.
