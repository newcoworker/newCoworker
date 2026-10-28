# Shared VPS worker heartbeat protocol

One heartbeat system for all seven per-tenant VPS workers. This document is
the contract between the workers, the heartbeat table, and the fallback
sweeper. It supersedes the single-purpose `aiflow_worker_heartbeats` design
in PR #2131 (AiFlow worker README): one table, `worker_type` as a dimension,
one sweeper for all workers.

## Worker types

| Type | Worker | Queue table checked by the sweeper |
| --- | --- | --- |
| `aiflow` | AiFlow run worker | `ai_flow_runs`, status `queued`, claim window open |
| `coworker` | Coworker chat reply worker | `coworker_jobs`, status `queued` |
| `messenger` | Messenger reply worker | `messenger_jobs`, status `queued` |
| `social` | Social post publishing worker | `social_posts`, status `scheduled`, `publish_at` due |
| `email` | Email campaign worker | `email_campaigns`, status `scheduled` or `sending` |
| `sms` | Scheduled SMS worker | `scheduled_sms`, status `pending`, `send_at` due |
| `outreach` | Outreach worker | `outreach_prospects`, status `queued` |

## How a worker reports

Environment on the VPS (written by `deploy-client.sh` at provision time,
same trust model as chat-worker):

- `BUSINESS_ID` - this VPS's business; the worker only ever reports for it.
- `WORKER_TYPE` - one of the types above, fixed at deploy time.
- `WORKER_VERSION` - container image tag or git sha, for debugging.
- `SUPABASE_URL` - central Supabase project URL.
- `SUPABASE_SERVICE_ROLE_KEY` - service role key (bypasses RLS).

Every 60 seconds, the worker calls the RPC (PostgREST, service role key):

```
POST /rest/v1/rpc/record_vps_worker_heartbeat
{
  "p_business_id": "<BUSINESS_ID>",
  "p_worker_type": "<WORKER_TYPE>",
  "p_worker_version": "<WORKER_VERSION>"
}
```

Equivalent alternative: upsert the `vps_worker_heartbeats` row directly
(`business_id`, `worker_type`, `last_seen_at = now()`). The RPC is canonical
because it keeps the upsert logic in one place.

The heartbeat call must never block run execution: fire it on a timer,
best effort, and log failures without failing the worker loop. A missed
beat is how the sweeper learns the VPS is down; a worker that crashes on a
failed beat would hide the signal.

## How the sweeper works

Chain: pg_cron every 2 minutes -> Edge function
`vps-worker-fallback-sweep` -> `POST /api/internal/vps-worker-fallback-sweep`
-> `runVpsWorkerFallbackSweep()` in `src/lib/vps/worker-heartbeat.ts`.

- Stale threshold: `last_seen_at` older than 5 minutes. Workers report every
  60s, so 5 minutes tolerates a few missed beats without flapping.
- Activation: a stale row WITH queued work (per the table above) gets
  `fallback_active = true`, `fallback_activated_at = now()`, and a `warn`
  row in `system_logs` (source `vps-worker-fallback`, event
  `fallback_activated`).
- A stale row with NO queued work is left alone: no flag, no log. Nothing
  is waiting, so there is nothing to fall back to.
- Deactivation: a row with `fallback_active = true` whose heartbeat is
  fresh again gets the flag cleared and an `info` log
  (event `fallback_deactivated`).
- A row that stays stale and flagged is counted as `stillActive` and left
  alone; the sweeper does not re-log every 2 minutes.
- Tenants with NO heartbeat row were never migrated. Their central sweeps
  remain primary. The sweeper ignores them entirely.

## What fallback_active means (the flag contract)

The sweeper never executes runs. The flag is the signal to each worker
type's central path: while it is set for (business, worker type), the
central path claims that tenant's work.

- `aiflow`: central ai-flow-worker claims globally today, so aiflow work is
  already covered while the flag is set. Once central claim exclusion
  lands (skip tenants with active VPS workers), it MUST exempt
  `fallback_active` tenants, or a down VPS would stall its tenant instead
  of falling back.
- The other six types: the same rule applies to each central sweep as it
  migrates. Until a type migrates, its central sweep is primary and the
  flag is informational only.

## Run reclaim (separate mechanism)

A worker that dies mid-run leaves claimed rows in `running`/`processing`
with a stale `claimed_at`. Each worker type's existing stale reclaim
(aiflow: `reclaim_stale_ai_flow_runs`, 15 min; coworker/messenger: their
stale reclaim RPCs) flips those back to `queued`, so a restarted worker
or the central fallback re-picks them up. The heartbeat sweeper does not
do reclaim; it only decides when central should step in.

## Adding a new worker type

1. New migration: extend the `worker_type` CHECK constraint with the new
   value.
2. Add a case to `hasQueuedWork()` in `src/lib/vps/worker-heartbeat.ts`
   pointing at that type's queue table and "waiting" status.
3. Add the type to `WORKER_TYPES` and this document's table.
4. Wire the type's central path to respect `fallback_active` (see above).
5. Ship the worker with `WORKER_TYPE` set in its VPS `.env`.

## Supersession note

If the AiFlow-specific heartbeat follow-up PR (table
`aiflow_worker_heartbeats`) merged before this shared system, a follow-up
migration copies its rows here with `worker_type = 'aiflow'` and drops the
old table. Do not run both systems: two sweepers would double-log
transitions and disagree about fallback state.
