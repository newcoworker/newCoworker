# Per-tenant coworker reply worker (VPS service)

## Problem

The central coworker reply pipeline drains a shared `coworker_jobs` queue for
all businesses:

```
Channel webhook → insert coworker_jobs row → inline kick → central worker
pg_cron (every minute) → coworker-jobs-sweep Edge Function
  → POST /api/internal/coworker-worker
  → processCoworkerJobs (src/lib/coworker-channels/worker.ts)
  → claim_coworker_job(p_worker_id)  [global, all businesses, oldest first]
  → channel adapter runJob() → Gemini turn → provider send
```

The claim RPC orders by age across ALL businesses. The worker's own doc
comment says the point of one queue is that "a busy Slack workspace cannot
starve a Telegram thread" — but that reasoning is per-channel, not
per-tenant. A busy workspace belonging to tenant A CAN starve tenant B's
threads: if A floods the queue, B's reply jobs sit behind A's jobs
unclaimed. This is the same class of incident as Brett's 671-run AiFlow
backlog (Oct 28, 2026), except chat replies are real-time: a delayed AiFlow
run is annoying, a delayed chat reply loses a customer.

This service eliminates the shared queue: each tenant's VPS runs its own
worker that processes ONLY that tenant's reply jobs.

## Architecture

### Current (central worker)

```
Supabase Edge Function (coworker-jobs-sweep, per-minute cron)
  → /api/internal/coworker-worker
  → claim_coworker_job(p_worker_id)  [global, all businesses]
  → adapter.runJob(job) for any business
```

One worker, one queue, all tenants. A flood from tenant A delays tenant B.

### Proposed (per-tenant VPS workers)

```
Tenant A VPS (coworker-worker container)
  → claim_coworker_job(p_worker_id, p_business_id=A)  [only A's jobs]
  → adapter.runJob(job) for A's jobs only

Tenant B VPS (coworker-worker container)
  → claim_coworker_job(p_worker_id, p_business_id=B)  [only B's jobs]
  → adapter.runJob(job) for B's jobs only

... (one worker per VPS, one VPS per business)
```

No shared queue. No cross-tenant blocking. Adding a tenant adds a VPS with
its own worker capacity; central load does not grow.

### Naming note

This service is distinct from `vps/chat-worker`. chat-worker is the
Rowboat-based chat agent tooling (availability-guard, email-tool,
graph-db-build, memory-capture). coworker-worker is the reply-queue drain
for `coworker_jobs` (channel adapters + Gemini turn + provider send). The
names collide in casual conversation; the code paths do not overlap.

## Claim scoping

The `coworker_jobs` table already carries `business_id` (set at insert time
by `insertCoworkerUserMessage`). The `claim_coworker_job` RPC needs a new
optional parameter:

```sql
create or replace function public.claim_coworker_job(
  p_worker_id text,
  p_business_id uuid default null
)
-- When p_business_id is set, only claim jobs for that business:
--   where j.status = 'queued'
--     and j.attempts < 3
--     and (p_business_id is null or j.business_id = p_business_id)
--     and not exists (a 'processing' sibling in the same conversation)
--   order by j.created_at
--   for update of j, c skip locked
--   limit 1
```

The VPS worker passes its own `BUSINESS_ID` on every claim. The central
worker passes `null` (all businesses) as a fallback during migration, or
is disabled for migrated tenants (see Migration path).

Scoping preserves the properties that matter:

- **Per-conversation serialization is unchanged.** The RPC still refuses
  to claim a job while a sibling in the same conversation is
  'processing'. Within one business, message order per thread is exactly
  as today. Cross-business ordering was never a guarantee, only an
  artifact of the shared queue.
- **Age ordering within a business is unchanged.** Oldest-first still
  applies; it just applies per tenant instead of globally.
- **Attempts cap is unchanged.** Jobs with `attempts >= 3` are never
  claimed, same as today.

### Shared queue with business filter, not per-business queues

The design keeps ONE `coworker_jobs` table and filters by `business_id`
at claim time, rather than creating per-tenant tables. Reasons:

- The table already has `business_id`; no schema fan-out, no N-table
  polling, no migration per tenant.
- The central fallback worker (see below) can claim any tenant's jobs
  with one query, which is exactly what a fallback needs.
- This matches the AiFlow approach (PR #2130 fair claim, PR #2131 VPS
  worker): logical per-tenant queues in one table.

## Queue draining: poll, not push

The central worker is woken two ways: the per-minute cron sweep, and the
inline kick (`kickCoworkerWorker`) that each channel's webhook fires after
enqueue. The kick POSTs to the central `/api/internal/coworker-worker`
endpoint.

The VPS worker has no HTTP endpoint (background container, no ports), so
the webhook kick cannot reach it. The VPS worker therefore POLLS:

- **Poll interval: 2s default** (`COWORKER_WORKER_POLL_MS`). This is the
  reply-latency floor for migrated tenants: a job enqueued at T is picked
  up by T+2s worst case, versus the central path's inline kick (near
  instant) plus per-minute sweep as retry net.
- **Why 2s, not the central 60s sweep cadence:** chat is real-time. The
  AiFlow worker polls at 5s because AiFlow runs are minutes-long jobs; a
  2s poll on a tiny indexed query (`status='queued' AND
  business_id=$OWN`, with the existing `idx_coworker_jobs_status` index)
  is cheap, and the latency budget for a chat reply is seconds, not
  minutes.
- **Jobs per pass: 8** (`COWORKER_WORKER_MAX_JOBS`), matching the central
  worker's `MAX_JOBS_PER_RUN`. The loop claims one job at a time (the RPC
  returns 0 or 1 row), runs it through the adapter, then claims the next.
  A pass that finds no jobs ends immediately; the next poll starts 2s
  later.
- **The webhook inline kick stays central.** For migrated tenants, the
  kick still fires the central worker, which must SKIP migrated tenants
  (see Migration path) — otherwise the central worker would claim the
  job before the VPS worker's next poll, defeating the isolation. The
  kick is harmless for migrated tenants once the central claim excludes
  them: it wakes the central worker, which finds nothing claimable for
  that tenant and exits. The VPS worker's 2s poll is the real wake path.

## Authentication

The VPS worker authenticates to Supabase with the service role key, same
as aiflow-worker and chat-worker:

- `SUPABASE_URL` - central Supabase project URL
- `SUPABASE_SERVICE_ROLE_KEY` - service role key (bypasses RLS)
- `BUSINESS_ID` - this VPS's business; the worker ONLY claims jobs for
  this ID

The service role key is written to the VPS `.env` by
`deploy-client.sh` at provision time, same as the other VPS services. It
is NOT per-tenant scoped: the worker could theoretically claim another
tenant's jobs if it passed a different business_id, but it never does
(BUSINESS_ID is fixed at deploy time). A future hardening step could
issue per-tenant scoped keys, but the trust model here matches
aiflow-worker (VPS is a trusted tenant environment).

## Deployment

Follows the existing fleet redeploy pattern (PR #1996, PR #2131):

1. **Service spec** in `src/lib/vps/vps-service-redeploy.ts`:
   ```ts
   "coworker-worker": {
     key: "coworker-worker",
     sourceDir: "vps/coworker-worker",
     destDir: "/opt/coworker-worker",
     container: "coworker-worker",
     // No healthPort: background worker, health via heartbeat rows
   }
   ```

2. **Redeploy route** in
   `src/app/api/admin/vps/[businessId]/redeploy-coworker-worker/route.ts`:
   ```ts
   return handleServiceRedeploy(request, ctx, serviceSpec("coworker-worker"));
   ```

3. **Fleet page** (`/admin/fleet`) already lists all tenants with active
   VPSs; the coworker-worker redeploy endpoint is called per-tenant like
   the other services (voice-bridge, chat-worker, aiflow-render,
   aiflow-worker).

4. **Provisioning** (`vps/scripts/deploy-client.sh`): add coworker-worker
   to the set of containers deployed for new tenants. All tiers get the
   worker: it is lightweight (512m mem limit, polling loop + HTTP client),
   unlike aiflow-render which needs 1536m and is skipped on kvm1.

## Fallback strategy: what if a tenant's VPS is down?

If a tenant's VPS goes down, its reply jobs stall (they don't block
others, but they don't progress). For chat, stalling is worse than for
AiFlow: a reply delayed by an hour is a lost conversation, not just a
late job. The fallback thresholds are therefore TIGHTER than AiFlow's
(5-min staleness):

1. **Heartbeat + central fallback (recommended):** The VPS worker upserts
   a heartbeat row (`coworker_worker_heartbeats`: business_id,
   last_seen_at) every 30s. A central sweeper (cron, or the existing
   coworker-jobs-sweep path) checks for tenants whose heartbeat is stale
   (>2 min) AND who have queued jobs. For those tenants, the central
   worker temporarily claims their jobs (with `p_business_id` set) until
   the VPS worker resumes heartbeating. This is a safety net, not the
   primary path. The 2-min threshold bounds the worst-case reply delay
   for a dead VPS worker to ~2 min plus central processing time.

2. **Alerting:** When a heartbeat goes stale, emit an admin alert (same
   channel as VPS health alerts) so ops knows the tenant's reply worker
   is down. For chat, this alert should be higher priority than the
   AiFlow worker alert: a dead chat worker is customer-facing within
   minutes.

3. **Reclaim:** Jobs claimed by a dead VPS worker stay 'processing' with
   stale `claimed_at`. The existing `coworker_jobs_reclaim_stale` RPC
   flips them back to 'queued' (attempts < 3), so a restarted worker (or
   the central fallback) re-picks them up. The reclaim RPC needs the
   same `p_business_id` filter so the VPS worker reclaims only its own
   stale jobs; until that filter exists, the central sweeper keeps owning
   reclaim for all tenants. No jobs are lost either way.

## Migration path (coexistence with central worker)

Gradual rollout, no big-bang cutover:

1. **Phase 1 (this PR):** Scaffolding + design. VPS worker container
   builds and starts, but does NOT claim jobs (scaffold logs heartbeats
   only). Central worker continues to handle all tenants.

2. **Phase 2:** Implement reply execution in the VPS worker (port the
   channel adapter registry + Gemini inline engine + provider SDKs from
   `src/lib/coworker-channels/`, or extract a shared execution module
   importable by both the Next.js worker and the VPS worker). Deploy to
   ONE opt-in tenant (e.g., HQ itself) with the central worker still
   running. The VPS worker claims that tenant's jobs; the central
   worker's claim must EXCLUDE tenants with active VPS workers (add a
   `vps_worker_active` flag on businesses, or check heartbeat freshness
   in the central claim) to avoid double-claiming. Verify end-to-end:
   replies send correctly from the VPS, per-conversation order holds, no
   duplicates, no drops, p95 reply latency at or below the central path.

3. **Phase 3:** Roll out to all tenants, tier by tier (Enterprise first,
   then Standard, then Starter). Monitor heartbeat staleness and central
   fallback activations. Watch reply latency per tenant: the 2s poll
   should keep VPS-worker latency within ~2s of the central inline-kick
   path.

4. **Phase 4:** Once all tenants are on VPS workers and stable for 2
   weeks, disable the central worker's job-claiming path (keep it for
   the fallback sweeper only, or retire it entirely). The per-minute
   cron sweep becomes the fallback sweeper, not the primary drain.

## Resource sizing by plan tier

The worker itself is lightweight (polling loop + HTTP client, 512m mem
limit). Reply-turn cost is dominated by external API calls (Gemini,
Slack/Telegram APIs), not local compute. Sizing:

- **Starter (kvm1, 4GB):** Worker runs alongside voice-bridge,
  chat-worker, and aiflow-worker. 512m cap is fine. Max 8 jobs per pass,
  2s poll. If a Starter tenant floods their own queue, only their own
  VPS is affected.
- **Standard (kvm2, 8GB):** Same worker, same limits. Can also run
  aiflow-render sidecar (1536m) alongside.
- **Enterprise (larger VPS):** Same worker, poll interval tunable down
  to 1s if a tenant needs sub-2s reply latency. Enterprise tenants with
  very high message volume can get a second worker replica, though the
  per-conversation serialization means replicas mostly help across
  conversations, not within one thread.

The key scaling property: adding tenants adds VPS capacity linearly.
Central Supabase load grows only with the number of jobs (DB
reads/writes), not with worker contention. The 2s poll per tenant is one
tiny indexed query per VPS per 2s — at 100 tenants, ~50 queries/second
of cheap index lookups, which Supabase handles easily.

## What remains (follow-up PRs)

This PR is scaffolding + design only. Follow-up work:

1. **Migration:** Add `p_business_id` parameter to `claim_coworker_job`
   RPC (and to `coworker_jobs_reclaim_stale`, or leave reclaim central).
2. **Execution port:** Port the channel adapter registry + Gemini inline
   engine + provider SDKs from `src/lib/coworker-channels/` to the VPS
   worker, OR extract a shared execution module importable by both the
   Next.js worker and the VPS worker. This is the bulk of the work;
   adapters are provider-specific (Slack today, more channels later),
   so the port must preserve each adapter's behavior exactly, including
   the terminal-fail rule for unknown channels and the retryable-fail
   rule for worker crashes.
3. **Heartbeat table:** Create `coworker_worker_heartbeats` table +
   central fallback sweeper (2-min staleness threshold).
4. **Deploy script:** Add coworker-worker to `vps/scripts/deploy-client.sh`.
5. **Central claim exclusion:** Modify the central worker to skip
   tenants with active VPS workers (to avoid double-claiming during
   migration).
6. **Testing:** End-to-end test on a staging VPS before Phase 2 rollout,
   including a VPS-kill test verifying the central fallback picks up
   queued jobs within the 2-min threshold.

## Related

- PR #2131: Per-tenant VPS AiFlow worker (scoping PR). This PR follows
  the same pattern (scaffolding + design + service spec + redeploy route)
  for the coworker reply queue.
- PR #2130: Fair AiFlow claim (per-business queues in the shared worker).
  The same fair-claim idea could be applied to the central coworker
  worker as a stopgap during migration, but the VPS worker makes it
  unnecessary long-term.
- PR #1996: Admin fleet redeploy page (the deployment mechanism this
  service plugs into).
- Incident Oct 28, 2026: Brett's 671-run AiFlow backlog blocking other
  tenants. The coworker queue has the same shared-queue shape; this
  service prevents the chat equivalent.
