# Per-tenant AiFlow run worker (VPS service)

## Problem

The central Supabase Edge Function (`supabase/functions/ai-flow-worker/index.ts`)
claims AiFlow runs from a shared `ai_flow_runs` table for all businesses. When
one tenant floods the queue (e.g., Brett's BA Fitness "Weightloss Champion
Active/Inactive Reach Out (October)" campaign enqueued 671 runs on Oct 28, 2026,
which kept retrying on a timing-out calendar check), other tenants' new runs
(Amy's HomeLight referral, a KYP lead follow-up, HQ prospect follow-ups, Brian's
Ramon Hayes call) sit behind them unclaimed.

PR #2130 (fair claim: per-business queues via round-robin claiming) fixes the
symptom in the shared queue. This service eliminates the shared queue entirely:
each tenant's VPS runs its own worker that processes ONLY that tenant's runs.

## Architecture

### Current (central worker)

```
Supabase Edge Function (ai-flow-worker)
  → claim_ai_flow_runs(p_limit)  [global, all businesses]
  → execute runs for any business
```

One worker, one queue, all tenants. A bulk campaign from tenant A blocks
tenants B, C, D.

### Proposed (per-tenant VPS workers)

```
Tenant A VPS (aiflow-worker container)
  → claim_ai_flow_runs(p_limit, p_business_id=A)  [only A's runs]
  → execute A's runs

Tenant B VPS (aiflow-worker container)
  → claim_ai_flow_runs(p_limit, p_business_id=B)  [only B's runs]
  → execute B's runs

... (one worker per VPS, one VPS per business)
```

No shared queue. No cross-tenant blocking. Adding a tenant adds a VPS with its
own worker capacity; central load does not grow.

## Claim scoping

The `claim_ai_flow_runs` RPC needs a new optional parameter:

```sql
create or replace function public.claim_ai_flow_runs(
  p_limit int default 5,
  p_business_id uuid default null
)
-- When p_business_id is set, only claim runs for that business:
--   where r.status = 'queued'
--     and (p_business_id is null or r.business_id = p_business_id)
--     and (r.earliest_claim_at is null or r.earliest_claim_at <= now())
--   order by ... (with fair-claim round-robin from PR #2130, or plain
--   created_at within the single business, since there's no contention)
```

The VPS worker passes its own `BUSINESS_ID` on every claim. The central Edge
Function passes `null` (all businesses) as a fallback during migration, or is
disabled entirely once all tenants migrate.

## Authentication

The VPS worker authenticates to Supabase with the service role key, same as
chat-worker:

- `SUPABASE_URL` - central Supabase project URL
- `SUPABASE_SERVICE_ROLE_KEY` - service role key (bypasses RLS)
- `BUSINESS_ID` - this VPS's business; the worker ONLY claims runs for this ID

The service role key is written to the VPS `.env` by `deploy-client.sh` at
provision time, same as chat-worker's env. It is NOT per-tenant scoped: the
worker could theoretically claim another tenant's runs if it passed a different
business_id, but it never does (BUSINESS_ID is fixed at deploy time). A future
hardening step could issue per-tenant scoped keys, but the trust model here
matches chat-worker (VPS is a trusted tenant environment).

## Deployment

Follows the existing fleet redeploy pattern:

1. **Service spec** in `src/lib/vps/vps-service-redeploy.ts`:
   ```ts
   "aiflow-worker": {
     key: "aiflow-worker",
     sourceDir: "vps/aiflow-worker",
     destDir: "/opt/aiflow-worker",
     container: "aiflow-worker",
     // No healthPort: background worker, health via heartbeat rows
   }
   ```

2. **Redeploy route** in `src/app/api/admin/vps/[businessId]/redeploy-aiflow-worker/route.ts`:
   ```ts
   return handleServiceRedeploy(request, ctx, serviceSpec("aiflow-worker"));
   ```

3. **Fleet page** (`/admin/fleet`) already lists all tenants with active VPSs;
   the aiflow-worker redeploy endpoint is called per-tenant like the other
   services (voice-bridge, chat-worker, aiflow-render).

4. **Provisioning** (`vps/scripts/deploy-client.sh`): the deploy script's
   "AiFlow run worker" section syncs `vps/aiflow-worker` to `/opt/aiflow-worker`,
   writes its `.env`, and starts the container with `--force-recreate` for
   every NEW tenant, on ALL tiers (the worker is lightweight, 512m mem limit,
   unlike aiflow-render which needs 1536m and is skipped on kvm1). Existing
   tenants are NOT provisioned by re-running the deploy script: they get the
   worker via the fleet redeploy route in (2), which preserves the box's
   existing `.env`.

   `.env` variables written by the deploy script (required):
   - `SUPABASE_URL` - central Supabase project URL
   - `SUPABASE_SERVICE_ROLE_KEY` - service role key (deploy env name:
     `SUPABASE_SERVICE_KEY`, renamed on write like chat-worker's `.env`)
   - `BUSINESS_ID` - this VPS's business; the worker ONLY claims runs for
     this ID
   - `AIFLOW_WORKER_POLL_MS` (default 5000), `AIFLOW_WORKER_CLAIM_LIMIT`
     (default 3), `AIFLOW_WORKER_HEARTBEAT_MS` (default 60000) - tuning
     knobs, written with defaults (never empty: an empty value would parse
     as `Number("") = 0` in worker.mjs).

   Versioning is via `package.json` (`0.1.0`) plus the fleet redeploy
   codeMarker (`worker.mjs` contains `aiflow-worker`); there is no separate
   `WORKER_VERSION` env var.

## Fallback strategy: what if a tenant's VPS is down?

If a tenant's VPS goes down, its runs stall (they don't block others, but they
don't progress). Mitigations, in order of implementation:

1. **Heartbeat + central fallback (recommended):** The VPS worker upserts a
   heartbeat row (`aiflow_worker_heartbeats`: business_id, last_seen_at) every
   60s. A central sweeper (cron, or the Edge Function itself) checks for
   tenants whose heartbeat is stale (>5 min) AND who have queued runs older
   than the staleness threshold. For those tenants, the central Edge Function
   temporarily claims their runs (with `p_business_id` set) until the VPS
   worker resumes heartbeating. This is a safety net, not the primary path.

2. **Alerting:** When a heartbeat goes stale, emit an admin alert (same
   channel as VPS health alerts) so ops knows the tenant's worker is down.

3. **Reclaim:** Runs claimed by a dead VPS worker stay 'running' with stale
   `claimed_at`. The existing `reclaim_stale_ai_flow_runs` RPC (15-min window)
   flips them back to 'queued', so a restarted worker (or the central
   fallback) re-picks them up. No runs are lost.

## Migration path (coexistence with central Edge Function)

Gradual rollout, no big-bang cutover:

1. **Phase 1 (this PR):** Scaffolding + design. VPS worker container builds and
   starts, but does NOT claim runs (scaffold logs heartbeats only). Central
   Edge Function continues to handle all tenants.

2. **Phase 2:** Implement run execution in the VPS worker (port step handlers
   from the Edge Function, or extract a shared execution module). Deploy to
   ONE opt-in tenant (e.g., HQ itself) with the central worker still running.
   The VPS worker claims that tenant's runs; the central worker's claim query
   must EXCLUDE tenants with active VPS workers (add a `vps_worker_active`
   flag on businesses, or check heartbeat freshness in the central claim).
   Verify end-to-end: runs execute correctly on the VPS, no duplicates, no
   drops.

3. **Phase 3:** Roll out to all tenants, tier by tier (Enterprise first, then
   Standard, then Starter). Monitor heartbeat staleness and central fallback
   activations.

4. **Phase 4:** Once all tenants are on VPS workers and stable for 2 weeks,
   disable the central Edge Function's run-claiming path (keep it for the
   fallback sweeper only, or retire it entirely).

## Resource sizing by plan tier

The worker itself is lightweight (polling loop + HTTP client, 512m mem limit).
Run execution cost is dominated by external API calls (Telnyx, Meta, OpenAI,
etc.), not local compute. Sizing:

- **Starter (kvm1, 4GB):** Worker runs alongside voice-bridge and chat-worker.
  512m cap is fine. Claim limit 3 per poll (same as central worker today).
  If a Starter tenant floods their own queue, only their own VPS is affected.

- **Standard (kvm2, 8GB):** Same worker, higher claim limit (5-10) if needed.
  Can also run aiflow-render sidecar (1536m) alongside the worker.

- **Enterprise (larger VPS):** Same worker, claim limit tuned to volume.
  Enterprise tenants with high throughput can get a dedicated worker replica
  (2 containers) if needed, though this is likely unnecessary: the bottleneck
  is external APIs, not worker CPU.

The key scaling property: adding tenants adds VPS capacity linearly. Central
Supabase load grows only with the number of runs (DB reads/writes), not with
worker contention.

## What remains (follow-up PRs)

This PR is scaffolding + design only. Follow-up work:

1. **Migration:** Add `p_business_id` parameter to `claim_ai_flow_runs` RPC.
2. **Execution port:** Port run step handlers from
   `supabase/functions/ai-flow-worker/index.ts` (~15k lines) to the VPS worker,
   OR extract a shared execution module importable by both. This is the bulk
   of the work; estimate 2-3 PRs (core loop + step types, then edge cases).
3. **Heartbeat table:** Create `aiflow_worker_heartbeats` table + central
   fallback sweeper.
4. **Service spec + redeploy route:** Done in PR #2131 (`aiflow-worker`
   entry in `vps-service-redeploy.ts`, destDir `/opt/aiflow-worker`, plus
   the `redeploy-aiflow-worker` route).
5. **Deploy script:** Done in the deploy-script follow-up PR (this README's
   Deployment section documents it).
6. **Central claim exclusion:** Modify the central Edge Function to skip
   tenants with active VPS workers (to avoid double-claiming during migration).
7. **Testing:** End-to-end test on a staging VPS before Phase 2 rollout.

## Related

- PR #2130: Fair AiFlow claim (per-business queues in the shared worker).
  This VPS worker makes fair-claim unnecessary long-term, but #2130 is still
  worth merging as a stopgap for the central worker during migration.
- PR #1996: Admin fleet redeploy page (the deployment mechanism this service
  plugs into).
- Incident Oct 28, 2026: Brett's 671-run BA Fitness backlog blocking Amy's
  HomeLight referral, KYP lead, HQ prospects, and Brian's Ramon Hayes call.
  This service is the long-term fix for that class of incident.
