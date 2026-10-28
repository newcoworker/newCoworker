# Per-tenant scheduled SMS worker (VPS service)

## Problem

The central Supabase Edge Function (`supabase/functions/scheduled-sms-sweep`)
dispatches owner-scheduled outbound SMS for ALL businesses from one shared
queue. Every minute it calls `claim_due_scheduled_sms(p_limit)` (batch 25),
which claims due rows globally ordered by `send_at`, with no business filter.
When one tenant queues a large batch of scheduled texts (a campaign, a
rescheduled sequence, a bulk follow-up), that tenant's rows fill every claim
batch and other tenants' due messages wait behind them. This is the same
shared-queue starvation pattern as the AiFlow incident of Oct 28, 2026
(Brett's 671-run BA Fitness backlog blocking Amy's HomeLight referral, a KYP
lead follow-up, and HQ prospect follow-ups), and the same pattern PR #2131
addresses for AiFlow runs by moving execution to per-tenant VPS workers.

Scheduled SMS is time-sensitive in a way AiFlow runs are not: a text
scheduled for 9:00 AM that goes out at 11:30 AM because another tenant's
batch filled the queue is a missed appointment reminder, a late payment
nudge, a broken promise to a customer. The fix is the same: each tenant's
VPS runs its own worker that sends ONLY that tenant's scheduled SMS.

## Current (central worker)

```
Supabase Edge Function (scheduled-sms-sweep, every minute)
  -> claim_due_scheduled_sms(p_limit=25)  [global, all businesses, ORDER BY send_at]
  -> per row: tier gate, opt-out gate, Telnyx config, SMS cap reserve, Telnyx send
  -> mark sent / canceled / failed
```

One worker, one queue, all tenants. A bulk batch from tenant A delays
tenant B's due texts.

## Proposed (per-tenant VPS workers)

```
Tenant A VPS (scheduled-sms-worker container)
  -> claim_due_scheduled_sms(p_limit, p_business_id=A)  [only A's rows]
  -> same per-row gate chain, then Telnyx send

Tenant B VPS (scheduled-sms-worker container)
  -> claim_due_scheduled_sms(p_limit, p_business_id=B)  [only B's rows]
  -> same per-row gate chain, then Telnyx send

... (one worker per VPS, one VPS per business)
```

No shared queue. No cross-tenant blocking. Adding a tenant adds a VPS with
its own sending capacity; central load does not grow.

## Claim scoping

The `claim_due_scheduled_sms` RPC (defined in
`supabase/migrations/20260726000000_scheduled_template_sms.sql`) needs a new
optional parameter, in a follow-up migration stamped with
`scripts/new-migration.sh` (per repo migration rules):

```sql
create or replace function public.claim_due_scheduled_sms(
  p_limit integer,
  p_business_id uuid default null
)
-- When p_business_id is set, only claim rows for that business:
--   where (status = 'pending' and send_at <= now()
--          or status = 'sending' and claimed_at < now() - interval '10 minutes')
--     and (p_business_id is null or business_id = p_business_id)
--   order by send_at
--   limit greatest(1, least(p_limit, 100))
--   for update skip locked
```

Notes on the existing claim semantics, which the VPS worker must preserve:

- `FOR UPDATE SKIP LOCKED` means two overlapping invocations never claim
  the same row. The VPS worker and the central sweeper can safely overlap
  during migration (see below) as long as both go through this RPC.
- A row left in `'sending'` is reclaimable after 10 minutes (the sweeper
  died mid-dispatch). The Telnyx idempotency key `scheduled_sms:<id>` makes
  the retried send safe: the dispatch path checks `sms_outbound_log` for a
  prior send of the same row and reuses its `telnyx_message_id` instead of
  sending twice. Any reimplementation of the dispatch path MUST preserve
  this idempotency check, or a crash mid-send becomes a duplicate text.
- The existing `scheduled_sms_due_idx (status, send_at)` supports the global
  claim; the business-scoped claim is served by the existing
  `scheduled_sms_business_idx (business_id, send_at desc)`. No new index is
  expected, but verify with EXPLAIN in the migration PR.
- The central sweeper passes `p_business_id = null` (all businesses) and
  remains the fallback for tenants without a VPS worker (see Fallback).

## Dispatch gate chain (must be preserved verbatim in behavior)

The per-row gates in `supabase/functions/_shared/scheduled_sms.ts`
(`processDueScheduledSms` / `dispatchOne`) are the compliance and billing
contract for scheduled SMS. The VPS worker ports them, it does not redesign
them. One bad row must never wedge the batch: each failure marks THAT row
and moves on.

1. **Tier gate.** Scheduled SMS is a Standard/Enterprise perk
   (`scheduledSmsTierAllowed`: `standard` or `enterprise`). A downgrade
   between scheduling and dispatch voids the perk; the row fails, it does
   not send.
2. **CTIA opt-out.** `sms_is_opted_out` on the contact -> row is canceled,
   not failed. Never text an opted-out number.
3. **Do-not-contact.** `isContactDoNotContact(business_id, to_e164)` ->
   canceled. Same as opt-out: a hard stop, not a retry.
4. **Telnyx messaging configured.** Per-business settings from
   `business_telnyx_settings` (`telnyx_messaging_profile_id`,
   `telnyx_sms_from_e164`), falling back to platform env defaults
   (`TELNYX_MESSAGING_PROFILE_ID`, `TELNYX_SMS_FROM_E164`). No messaging
   profile -> row fails with `no_messaging`.
5. **Monthly SMS cap.** `try_reserve_sms_outbound_slot` reserves one unit
   (with destination-country multiplier) against the tenant's monthly
   allowance. Owner-scheduled sends are customer-facing and metered like
   any other outbound SMS. A cap hit fails the row and fires the
   once-per-period cap alert; it does not silently drop the message.
6. **Telnyx send.** `telnyxSendSms` with idempotency key
   `scheduled_sms:<id>` (encoded to the Telnyx-allowed charset), GSM-safe
   body normalization for coworker-queued rows (`sms_coworker`,
   `warm_call_followup` via `gsmSafeSmsText`), owner-composed rows sent
   verbatim. RCS agent resolution (`resolveRcsAgentId`) applies where
   configured.
7. **Outbound log.** The `sms_outbound_log` insert doubles as the
   idempotency marker (see Claim scoping). The row is marked `sent` with
   `sent_at` only after the log insert succeeds.

## Telnyx API handling: per-business credentials, 10DLC, carrier fees

- **API key is platform-level, not per-business.** The Telnyx API key comes
  from platform env (`TELNYX_API_KEY`). The VPS worker receives it via the
  VPS `.env` file, same as the service role key. It is a platform secret
  deployed to a trusted tenant environment, the same trust model as
  chat-worker. Rotating the platform key means redeploying the fleet; that
  is an accepted cost of this phase (see Future hardening).
- **10DLC identity is per-business.** The messaging profile id and sender
  number come from `business_telnyx_settings` per row, not from the worker's
  env. The worker MUST NOT substitute another tenant's profile: it only
  ever reads settings for `BUSINESS_ID`, and the claim filter guarantees it
  only ever holds rows for `BUSINESS_ID`. A mismatch (row business !=
  worker business) is a hard error, not a fallback to the platform default.
- **Carrier fees and metering.** Scheduled sends consume the tenant's
  monthly SMS allowance via the same reserve path as every other outbound
  SMS, including the destination-country multiplier and the auto-reload /
  pack-purchase recovery path (`retrySmsReserveAfterAutoReload`). Moving
  the send to the VPS changes WHERE the reserve call originates, not what
  it costs or how it is metered. The $19.50 one-time carrier registration
  (10DLC) fee is a signup-time charge and is unaffected by this change.
- **Compliance surface is unchanged.** CTIA opt-out, do-not-contact,
  GSM-7 encoding, idempotency, and cap metering all live in the shared
  dispatch logic, which the VPS worker ports rather than rewrites. The
  compliance review for the execution port should diff behavior against
  `_shared/scheduled_sms.ts`, not re-derive it.

## Sending window / quiet hours

Today, the scheduled-sms sweep does NOT enforce a sending window at
dispatch time. The send time is fixed at schedule time (`send_at`), and
quiet-hour deferral happens at ENQUEUE time: a warm-call follow-up that
would land in quiet hours is queued with a later `send_at`
(`warm_call_followup` rows), and the dashboard composer warns the owner
about the send time they pick. The claim only picks rows with
`send_at <= now()`.

The VPS worker preserves this exactly in Phase 1: claim due rows for its
business, send them. It does not invent a window the central worker never
had, because a window the owner did not ask for would delay texts the
owner explicitly scheduled.

Two things the execution port MUST get right about time:

1. **Timezone of `send_at`.** `send_at` is a `timestamptz`; the comparison
   `send_at <= now()` is timezone-independent in Postgres. The worker must
   not re-interpret `send_at` in local time. If a future feature adds a
   per-business sending window (e.g., "never send before 8 AM tenant
   time"), that window must be evaluated in the BUSINESS's timezone (from
   the `businesses` row), never the VPS's system timezone, and the
   deferred row must be re-queued with a new `send_at`, not held in
   memory (a held row is lost on container restart).
2. **Clock skew.** The claim uses the DATABASE clock (`now()`), not the
   VPS clock, so VPS clock drift cannot cause early or late sends. The
   worker's poll interval only affects how promptly a due row is picked
   up after its `send_at`, not whether it is due.

## Auth

Same trust model as chat-worker and the aiflow-worker scoping PR:

- Service role key + `BUSINESS_ID` from the VPS `.env` file. The worker
  runs in a trusted tenant environment and only claims its own
  `business_id`, fixed at deploy time.
- The service role key bypasses RLS; the business filter is enforced by
  the worker passing its own `BUSINESS_ID` to the RPC, not by RLS policy.
  A compromised VPS worker could in principle pass another business_id;
  that is the same exposure chat-worker already has, and per-tenant scoped
  keys are the future hardening step (see below), not a Phase 1 blocker.
- The Telnyx API key is likewise platform env deployed to the VPS.
  No per-tenant Telnyx keys exist today; the per-business identity is the
  messaging profile, not the API key.

## Deployment

Plugs into the existing fleet redeploy system (PR #1996). Service spec
added to `src/lib/vps/vps-service-redeploy.ts` (sourceDir
`vps/scheduled-sms-worker`, destDir `/opt/scheduled-sms-worker`, container
`scheduled-sms-worker`, no HTTP health port). Redeploy route follows the
same thin-wrapper pattern as aiflow-render, chat-worker, and aiflow-worker.
The `/admin/fleet` page already lists all tenants with active VPSs, so the
worker can be pushed per-tenant like the other services.

Provisioning via `vps/scripts/deploy-client.sh` is follow-up work. The
worker is lightweight (polling loop + HTTP client, 512m mem limit),
unlike aiflow-render which is skipped on small tiers. All tiers get the
worker: scheduled SMS is a Standard/Enterprise perk, but the container
itself is cheap to run everywhere, and a Starter tenant that upgrades
should not need a provisioning run to start receiving scheduled sends.

Poll cadence: the central sweep runs every minute. The VPS worker polls
on the same cadence by default (60s), configurable via
`SCHEDULED_SMS_WORKER_POLL_MS`. A due row is therefore picked up within
~60s of its `send_at` plus dispatch time, matching today's latency. A
shorter poll interval is possible but buys little: SMS delivery itself
dominates the latency, and each poll is a cheap indexed RPC.

## Fallback (VPS down)

A tenant's VPS being down must delay that tenant's texts, never lose them
and never block other tenants. Two mechanisms, mirroring the aiflow-worker
design:

1. **Heartbeat rows.** The worker upserts a heartbeat row
   (`scheduled_sms_worker_heartbeats`: `business_id`, `last_seen_at`)
   every 60s. This table is created in a follow-up migration (stamped
   with `scripts/new-migration.sh`).
2. **Central sweeper fallback.** A central sweeper checks for tenants with
   stale heartbeats (>5 min) AND due rows, then temporarily claims their
   rows via the central Edge Function (which passes `p_business_id = null`
   today, and can pass the specific business_id once the RPC filter
   lands). When the VPS worker resumes and heartbeats again, the central
   sweeper stops picking up that tenant's rows. Overlap is safe because
   both paths claim through the same RPC with `FOR UPDATE SKIP LOCKED`,
   and the Telnyx idempotency key makes a double-claimed send safe.

Additionally, the existing 10-minute stale-claim reclaim already covers
the case where the VPS worker dies mid-dispatch: a row stuck in
`'sending'` is reclaimable by either the restarted worker or the central
sweeper, and the outbound-log idempotency check prevents a duplicate
send.

Admin alerting on stale heartbeats (a tenant whose worker has been silent
for >15 min) is planned but not in this PR; the existing sweep watchdog
is the model.

## Migration path (coexistence, no big-bang cutover)

1. **Phase 1 (this PR): Scaffolding only.** Worker builds and starts but
   does NOT claim or send SMS. Central Edge Function handles all tenants.
   Deploying the scaffold is safe: it only logs heartbeats (once the
   heartbeat table exists) and proves the container runs on a VPS.
2. **Phase 2: Execution port.** Port `processDueScheduledSms` /
   `dispatchOne` from `supabase/functions/_shared/scheduled_sms.ts` (plus
   its `_shared` dependencies: telnyx client, compliance, cap reserve,
   do-not-contact, RCS resolution) to the VPS worker, OR extract a shared
   execution module both can import. Deploy to ONE opt-in tenant (HQ)
   with central claim exclusion for that tenant (the central sweeper
   skips business_ids with a live VPS worker heartbeat). Verify no
   duplicates (outbound-log check), no drops (every due row reaches a
   terminal state), and no cap-metering drift (reserve counts match).
   This is the bulk of the work and the highest-risk step: SMS is
   customer-facing and compliance-gated, so Phase 2 needs a full
   behavior diff against the central worker, not just "it sends."
3. **Phase 3: Tier rollout.** Standard -> Enterprise -> (Starter tenants
   have no scheduled SMS perk, but the worker still deploys so an upgrade
   needs no provisioning run). Roll out in waves with heartbeat
   monitoring; any tenant whose worker goes silent falls back to central
   automatically.
4. **Phase 4: Retire the central claim path.** After 2 weeks stable with
   all migrated tenants on VPS workers, the central Edge Function becomes
   fallback-only (it claims only for tenants with stale heartbeats). The
   every-minute global sweep can then be relaxed to a fallback sweeper
   cadence, or kept as-is for safety. Do not delete the central worker
   until the fallback has proven itself in a real VPS outage.

## Resource sizing

The worker is I/O-bound (Supabase RPC + Telnyx API calls), not
compute-bound. 512m mem limit, no CPU pinning. Run cost is dominated by
Telnyx send latency and the per-row gate queries, not local compute.
Starter (kvm1, 4GB) can run it alongside voice-bridge and chat-worker.
The key scaling property: adding tenants adds VPS capacity linearly;
central Supabase load grows only with send volume, not worker contention.

## Future hardening (not in this PR)

- Per-tenant scoped Supabase keys (or a signed claim token) so a
  compromised VPS worker cannot claim another tenant's rows even by
  passing a different business_id.
- Per-tenant Telnyx sub-account keys, if Telnyx supports them, so a
  leaked platform key does not expose all tenants' sending.
- A per-business sending window feature (tenant-configured quiet hours
  enforced at dispatch time in the business timezone), if owners ask for
  it. The claim-filter design accommodates it: the window check would
  live in the RPC or in the dispatch gate, evaluated against the business
  timezone.
- Deploy-script integration (`vps/scripts/deploy-client.sh`) so new
  tenants get the worker at provisioning time, not via a later fleet
  redeploy.

## What remains (follow-up PRs)

1. Migration adding `p_business_id` to `claim_due_scheduled_sms` (stamp
   with `scripts/new-migration.sh`).
2. Execution port: `processDueScheduledSms` / `dispatchOne` and its
   `_shared` dependencies to the VPS worker, OR a shared execution module
   (bulk of the work; needs a behavior diff against the central worker).
3. Heartbeat table (`scheduled_sms_worker_heartbeats`) + central fallback
   sweeper (skip business_ids with live heartbeats; claim stale ones).
4. Deploy script integration (`vps/scripts/deploy-client.sh`).
5. Central claim exclusion for migrated tenants (to avoid double work;
   safe to overlap via SKIP LOCKED, but exclusion reduces wasted polls).
6. E2E test on a staging VPS before Phase 2 rollout (schedule a text,
   verify send, verify idempotency on worker restart mid-send, verify
   fallback when the worker is stopped).
