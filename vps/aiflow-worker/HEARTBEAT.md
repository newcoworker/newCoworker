# AiFlow worker: shared heartbeat wiring

> Retained as design reference only. The per-tenant VPS aiflow-worker
> itself was removed (its deploy-client.sh provisioning, its redeploy
> route, its registry entry, and its next.config tracing entry are gone),
> so no VPS provisions this worker anymore. The shared heartbeat system
> it describes lives in `vps/worker-heartbeat-protocol.md`, which is the
> canonical contract; this file keeps only the AiFlow-specific checklist
> and flag-contract detail that is not spelled out there.

This document is the AiFlow side of the shared VPS worker heartbeat
system. The heartbeat table and the fallback sweeper themselves live in
PR #2152 (shared `vps_worker_heartbeats` table, `vps/worker-heartbeat-protocol.md`).
This file only records what is specific to the AiFlow worker, so the two
designs can never disagree.

## Heartbeat: what the AiFlow worker sends

Every 60 seconds, the tenant VPS `aiflow-worker` container upserts its
row in the shared table with `worker_type = 'aiflow'`:

```sql
select record_vps_worker_heartbeat(
  p_business_id := '<this VPS business id>',
  p_worker_type := 'aiflow',
  p_worker_version := '<worker build version, or null>'
);
```

Auth: the service-role key from the VPS `.env` file (same trust model as
chat-worker: `BUSINESS_ID` is fixed at deploy time, the VPS is a trusted
tenant environment). The worker never heartbeats for any other business.

Worker implementation checklist (for the execution port, PR #2144):

- Send one heartbeat immediately on startup, so a freshly deployed worker
  is never mistaken for dead during its first minute.
- Heartbeat on its own 60-second timer, independent of the poll loop, so
  a worker stuck executing a long run still proves it is alive.
- Send `worker_version` on every heartbeat once versions exist.
- Never retry a failed heartbeat in a tight loop: log it and wait for
  the next 60-second tick. A heartbeat outage longer than 5 minutes
  triggers central fallback, which is the safe outcome, not an error to
  mask with retries.

## Fallback: what happens when the AiFlow worker dies

The shared sweeper (pg_cron every 2 minutes) treats a heartbeat older
than 5 minutes as stale. For a stale `aiflow` heartbeat WITH claimable
queued runs (`ai_flow_runs`, status `queued`), it sets
`fallback_active = true` and logs a warn row to `system_logs`. When the
heartbeat resumes, it clears the flag and logs deactivation. The sweeper
itself never executes runs; the flag is the contract.

The flag contract for AiFlow, in order:

1. Today, the central ai-flow-worker claims globally, so a fallback
   tenant is already covered by the normal tick. The flag is
   informational until step 2 lands.
2. Once central claim exclusion lands (follow-up from PR #2131: the
   central worker must skip tenants with active VPS workers, to avoid
   double-claiming), the exclusion MUST exempt `fallback_active`
   tenants: a tenant whose VPS died must keep being claimed centrally
   until its worker resumes. Excluding a fallback tenant would stall
   its runs with no worker at all, which is exactly the failure this
   system exists to prevent.
3. The moment the VPS worker resumes heartbeating, the sweeper clears
   the flag and central exclusion applies again. No manual intervention,
   no flag flip. If the worker resumes mid-claim, the claim RPC's
   `FOR UPDATE SKIP LOCKED` keeps the central worker and the VPS worker
   from leasing the same run.

## Scoped claim: how the VPS worker claims its own runs

The VPS worker claims via the `p_business_id` parameter added to
`claim_ai_flow_runs` (migration
`20261028192821_aiflow_claim_business_filter.sql`, completing
follow-up #1 from PR #2131):

```sql
select * from claim_ai_flow_runs(
  p_limit := 3,
  p_business_id := '<this VPS business id>'
);
```

With `p_business_id` NULL (the default), the claim is exactly the
fair-claim behavior from PR #2130. Only an explicit business_id narrows
the claim, so the central worker's behavior for healthy tenants is
unchanged.

## Interaction with run reclaim

Runs claimed by a dead VPS worker stay `running` with a stale
`claimed_at`. The existing `reclaim_stale_ai_flow_runs` RPC (15-minute
window, run by the central worker's tick) flips them back to `queued`, so
a restarted worker (or the central fallback) re-picks them up. No runs
are lost when a VPS dies mid-run.

## Superseded design note

PR #2131 originally designed an AiFlow-only `aiflow_worker_heartbeats`
table plus a kick-based fallback sweeper that would actively claim
stale tenants' runs. PR #2152 supersedes that design with one shared
table and a flag-based sweeper for all seven VPS workers. Do not build
the AiFlow-only table or the kick-based sweeper: running both systems
would double-flag tenants and double-claim runs. This file and the
`p_business_id` migration are the complete AiFlow-side follow-up.
