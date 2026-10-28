# Per-tenant Messenger reply worker (VPS service)

## Problem

The central worker (`src/app/api/internal/messenger-worker/route.ts`,
backed by `src/lib/messenger/worker.ts`) drains Messenger reply jobs from a
shared `messenger_jobs` queue for all businesses. It is kicked inline by the
Meta webhook route on every enqueue and retried by the per-minute
`messenger-jobs-sweep` cron. The claim RPC (`claim_messenger_job`) takes the
globally oldest queued job with no business filter.

That is the same shape as the AiFlow queue problem (Oct 28, 2026: one
tenant's 671-run backlog starved other tenants). For Messenger the stakes are
higher because replies are real-time: if one business gets a flood of
Facebook messages, other businesses' customer replies wait behind them in
the same queue. A delayed AiFlow run is annoying; a delayed chat reply loses
a customer.

This service eliminates the shared queue for Messenger replies: each
tenant's VPS runs its own worker that processes ONLY that tenant's jobs.

## Scope note

This worker moves the `messenger_jobs` queue processing. That queue covers
the conversations handled by `src/lib/messenger/worker.ts` today (Messenger
and Instagram DM conversations, plus WhatsApp conversations routed through
the same worker). The per-channel webhook ingestion stays central (see
"Webhook flow" below); only the reply-job processing moves to the VPS.

The separate `coworker-jobs-sweep` (webchat and other channels) is a
different queue and a different PR.

## Architecture

### Current (central worker)

```
Meta webhook → enqueue messenger_jobs row → inline kick to
  /api/internal/messenger-worker → processMessengerJobs()
    → claim_messenger_job(p_worker_id)   [global, all businesses]
    → per job: conversation + transcript, 24h-window gate, Gemini turn,
      Send API (page token), atomic commit (messenger_job_complete)

Per-minute messenger-jobs-sweep cron → same route (retry net: stale-claim
reclaims + anything the inline kick missed)
```

One worker, one queue, all tenants. A message flood from tenant A delays
tenant B's replies.

### Proposed (per-tenant VPS workers)

```
Tenant A VPS (messenger-worker container)
  → claim_messenger_job(p_worker_id, p_business_id=A)  [only A's jobs]
  → process A's jobs (same pipeline as today)

Tenant B VPS (messenger-worker container)
  → claim_messenger_job(p_worker_id, p_business_id=B)  [only B's jobs]
  → process B's jobs

... (one worker per VPS, one VPS per business)
```

No shared queue. No cross-tenant blocking. Adding a tenant adds a VPS with
its own worker capacity; central load does not grow.

## Claim scoping

`claim_messenger_job` needs a new optional parameter. The jobs table already
carries `business_id` directly, so no join change is needed:

```sql
create or replace function public.claim_messenger_job(
  p_worker_id text,
  p_business_id uuid default null
)
-- When p_business_id is set, only claim jobs for that business:
--   where j.status = 'queued'
--     and (p_business_id is null or j.business_id = p_business_id)
--     and j.attempts < 3
--     and no 'processing' job exists on the same conversation
--   order by j.created_at
--   for update of j, c skip locked
--   limit 1
```

All existing guards stay exactly as they are: attempts bound, the
per-conversation serialization (skip conversations with a processing job,
lock the conversation row against racing claims), and FOR UPDATE SKIP
LOCKED. The filter is purely additive: the central worker passes null (all
businesses) during migration, the VPS worker passes its own BUSINESS_ID.

The VPS worker claims in a loop up to MESSENGER_WORKER_BATCH_LIMIT (8,
matching the central worker's batch size) per poll tick.

## Webhook flow: webhooks stay central

This is the one place Messenger differs from AiFlow, and it matters: the
VPS must NOT be exposed to public webhooks.

- Meta webhooks keep landing on the central webhook route, exactly as
  today. The central route still verifies the signature, upserts the
  conversation, and enqueues the `messenger_jobs` row. That path is fast,
  needs no per-tenant routing, and never touches the VPS.
- What changes is only who processes the queued job. For a migrated
  tenant, the webhook route does NOT inline-kick the central worker for
  that tenant's jobs; the tenant's VPS worker picks them up on its poll
  loop (5s default). For unmigrated tenants, the inline kick and the
  central worker behave exactly as today.
- The per-minute `messenger-jobs-sweep` cron stays as the central retry
  net during migration and becomes the fallback sweeper after it (see
  "Fallback").

Latency note: the central inline kick replies in well under a second;
the VPS poll loop at 5s adds up to ~5s of latency to a migrated tenant's
first reply. That is acceptable for a chat reply (well within Messenger
user expectations) and is the price of not exposing the VPS publicly. If
a tenant needs lower latency, the poll interval is tunable per VPS via
MESSENGER_WORKER_POLL_MS. A push-based kick (central route notifying the
VPS over the existing SSH channel) is possible later but is not needed
for the first rollout.

## 24-hour window gate

Meta's 24-hour standard messaging window is enforced in the worker, not
the queue, and it moves with the worker unchanged:

- Per job, the VPS worker loads the conversation and checks
  `messengerWindowOpen` (last_user_message_at within 24h) before running
  the Gemini turn, exactly as `processMessengerJobs` does today.
- A job outside the window is failed/requeued by the same logic as today;
  the VPS worker does not invent new window behavior.
- The window clock lives on the conversation row in Supabase, so the VPS
  worker and the central worker read the same source of truth. No clock
  skew issue: the gate compares stored timestamps, not the VPS clock.

## Tier gate

The central worker gates Messenger on plan tier
(`messengerAllowedForTier`; manual send stays on Starter, auto-reply is
gated). The VPS worker applies the same gate, reading the business tier
from Supabase, before running the Gemini turn. A migrated Starter tenant
behaves exactly as it does centrally today.

## Auth

Service role key + BUSINESS_ID from the VPS `.env` file, the same trust
model as chat-worker and the AiFlow worker scaffold:

- The worker is deployed to a trusted tenant environment and only claims
  its own business_id (fixed at deploy time via BUSINESS_ID).
- The service role key bypasses RLS, which the worker needs to read
  conversations, resolve the page token from `meta_connections`, and call
  the claim/complete RPCs.
- The page token itself is resolved per job from `meta_connections` (the
  same `getActiveMetaConnectionByPageId` lookup the central worker does),
  not stored on the VPS. If a token is revoked, the VPS worker hits the
  same `isMetaTokenDead` / `reportMetaCallFailure` path as today.
- No per-tenant scoped keys in this phase; that is a future hardening
  step (same as the AiFlow worker).

## Deployment

Plugs into the existing fleet redeploy system (PR #1996):

- Service spec added to `src/lib/vps/vps-service-redeploy.ts`
  (sourceDir `vps/messenger-worker`, destDir `/opt/messenger-worker`,
  container `messenger-worker`, no HTTP health port).
- Redeploy route
  `src/app/api/admin/vps/[businessId]/redeploy-messenger-worker/route.ts`
  follows the same thin-wrapper pattern as chat-worker and aiflow-render.
- Fleet panel entry added so the worker can be pushed per-tenant like the
  other services.
- Provisioning via `vps/scripts/deploy-client.sh` is follow-up work; all
  tiers get the worker (512m mem limit, lightweight, unlike aiflow-render
  which is skipped on kvm1). Messenger replies are I/O-bound (Gemini +
  Send API calls), so a Starter box can run this alongside voice-bridge
  and chat-worker.

## Fallback (VPS down)

If a tenant's VPS goes down, its replies must not stall silently:

- Heartbeat rows (`messenger_worker_heartbeats`: business_id,
  last_seen_at) every 60s from the VPS worker.
- A central sweeper checks for migrated tenants with stale heartbeats
  (>5 min) AND queued jobs, then temporarily processes their jobs via the
  central worker until the VPS worker resumes (same claim RPC with
  p_business_id set, or the central null-business path).
- Existing stale-claim reclaim (`reclaimStaleMessengerJobs`) handles jobs
  left 'processing' by a crashed worker: they return to 'queued' and are
  re-picked up by whichever worker is alive.
- Admin alerting on stale heartbeats is also planned, so a dead VPS
  worker is visible before customers notice.

Note the send-before-commit ordering from the central worker still
applies: a failed send leaves the job claimed and the reclaim sweep
retries it; a failed commit after a successful send is logged loudly and
left to the reclaim path, and the complete RPC's idempotent replay plus
the superseded-sibling logic keep a retried turn from double-writing the
transcript. The fallback worker must preserve that ordering, not
double-send.

## Migration path (coexistence)

Phased, no big-bang cutover:

1. Phase 1 (this PR): Scaffolding only. Worker builds and starts but does
   NOT claim jobs. Central worker handles all tenants.
2. Phase 2: Implement processing (port the pipeline from
   `src/lib/messenger/worker.ts`, ~416 lines plus the engine, staff-turn,
   and db modules it calls, or extract a shared module). Add the
   `p_business_id` migration (stamped with `scripts/new-migration.sh`).
   Deploy to ONE opt-in tenant (HQ) with central inline-kick exclusion
   for that tenant. Verify no duplicates, no drops, no double-sends, and
   that 24h-window gating behaves identically.
3. Phase 3: Roll out tier by tier (Enterprise, then Standard, then
   Starter), watching heartbeat and fallback-sweeper metrics.
4. Phase 4: After 2 weeks stable, retire the central claim path for
   migrated tenants (keep the fallback sweeper for dead-VPS coverage).

## Resource sizing

The worker is lightweight (polling loop + HTTP clients, 512m cap). Reply
cost is dominated by Gemini API calls and the Send API, not local
compute. Starter (kvm1, 4GB) can run it alongside voice-bridge and
chat-worker. Standard (kvm2, 8GB) and Enterprise get higher batch limits
if needed. Key scaling property: adding tenants adds VPS capacity
linearly; central Supabase load grows only with job count, not worker
contention.

## What remains (follow-up PRs)

1. Migration adding `p_business_id` to `claim_messenger_job` (stamp with
   `scripts/new-migration.sh`).
2. Processing port: the pipeline from `src/lib/messenger/worker.ts`
   (conversation + transcript load, 24h-window gate, tier gate, Gemini
   turn, Send API, atomic commit), or a shared execution module used by
   both the central route and the VPS worker.
3. Heartbeat table + central fallback sweeper (stale heartbeat detection
   + temporary central processing for dead-VPS tenants).
4. Central webhook inline-kick exclusion for migrated tenants (so the
   central worker and the VPS worker never race on the same job).
5. Deploy script integration (`vps/scripts/deploy-client.sh`).
6. E2E test on a staging VPS before Phase 2 rollout (send a test
   Messenger message, verify single reply, no duplicate, window gate
   intact).
