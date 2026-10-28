# Per-tenant email campaign sender worker (VPS service)

## Problem

The central per-minute email-campaign-sweep (pg_cron -> Edge function
`supabase/functions/email-campaign-sweep` -> `POST
/api/internal/email-campaign-sweep` -> `processCampaignSweep()` in
`src/lib/campaigns/send.ts`) processes campaigns for ALL businesses in one
pass:

1. Promotion: `listDueScheduledCampaigns` selects scheduled campaigns with
   `send_at <= now()`, ordered by `send_at`, LIMIT 20, with no business
   filter.
2. Drain: `listSendingCampaigns` selects sending campaigns, LIMIT 20, with
   no business filter. Each campaign drains up to 50 pending recipients
   (`CAMPAIGN_BATCH_PER_SWEEP`) per pass via Resend.

One tenant with many scheduled or sending campaigns can occupy the whole
pass and delay every other tenant's campaign sends. The code itself already
documents this shape: a downgraded tenant with 20+ past-due campaigns once
occupied the whole due-list page on every pass and starved every other
tenant (fixed for that case by unscheduling tier-blocked campaigns, but the
shared-pass contention remains for legitimate high-volume tenants).

This service eliminates the shared sweep: each tenant's VPS runs its own
worker that sends ONLY that tenant's campaigns. This follows the same
pattern as the per-tenant AiFlow worker (PR #2131).

## Architecture

### Current (central sweep)

```
pg_cron (per minute) -> Edge email-campaign-sweep
  -> POST /api/internal/email-campaign-sweep
  -> processCampaignSweep()
    -> listDueScheduledCampaigns (LIMIT 20, all businesses)
    -> listSendingCampaigns (LIMIT 20, all businesses)
    -> per campaign: 50 sends via Resend (shared platform key)
```

One sweep, one pass, all tenants. A bulk campaign from tenant A delays
tenant B's campaigns.

### Proposed (per-tenant VPS workers)

```
Tenant A VPS (email-campaign-worker container)
  -> email_campaigns where business_id = A and status = 'scheduled'
     and send_at <= now()  [only A's campaigns]
  -> email_campaigns where business_id = A and status = 'sending'
  -> per campaign: 50 sends via Resend

Tenant B VPS (email-campaign-worker container)
  -> same, scoped to B
```

No shared pass. No cross-tenant blocking. Adding a tenant adds a VPS with
its own sender capacity; central load does not grow.

## Claim scoping

Unlike the AiFlow claim RPC (which needs a new `p_business_id` parameter),
campaign scoping needs NO migration: the list queries are plain Supabase
selects, and the worker adds a business filter:

```js
// Due campaigns for THIS business only:
supabase.from("email_campaigns").select()
  .eq("business_id", BUSINESS_ID)
  .eq("status", "scheduled")
  .lte("send_at", nowIso)
  .order("send_at", { ascending: true })
  .limit(20);

// Sending campaigns for THIS business only:
supabase.from("email_campaigns").select()
  .eq("business_id", BUSINESS_ID)
  .eq("status", "sending")
  .order("started_at", { ascending: true })
  .limit(20);
```

Recipient-level safety already exists and is unchanged: `claimRecipient`
atomically moves a recipient pending -> sent conditional on
`status = 'pending'`, so even if the central sweep and a VPS worker both
look at the same campaign during migration, a recipient can never receive
the campaign twice. The at-most-once bias is deliberate for marketing
mail: a duplicate is a spam complaint, a rare crash-window loss is
harmless.

What still needs migration-time care is PACE, not correctness: if both
workers drain the same campaign, the send pace doubles (100 per pass
instead of 50). Phase 2 (below) excludes migrated tenants from the central
sweep so only one worker drains each campaign.

## Resend API key handling

Today the central sweep sends with a SINGLE shared platform key:
`process.env.RESEND_API_KEY`, passed to `sendOwnerEmail(apiKey, ...)` for
every tenant. The From address is the tenant's AI mailbox address at the
platform email domain (`tenantMailboxAddress`), and Reply-To is the owner's
email, so tenant identity comes from the From address, not the key.

Phase 1 (this design) keeps the shared key: the VPS `.env` (written by
`deploy-client.sh` at provision time) carries `RESEND_API_KEY` alongside
`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`, same trust model as the
service role key and the same as chat-worker. The worker is deployed to a
trusted tenant environment; it could theoretically send as another tenant
if it passed a different business_id, but it never does (BUSINESS_ID is
fixed at deploy time, and the From address is derived from it).

Future hardening (not in this PR): per-business Resend subaccounts or
dedicated API keys per tenant, so a leaked VPS env cannot send as another
tenant and so Resend-side reputation is isolated per tenant. That requires
Resend account provisioning per tenant plus a key-lookup step in the
worker; it is a separate PR, not a blocker for the VPS move.

## Rate limiting

Three limits interact; the VPS worker must respect all three:

1. **Per-campaign per-pass batch (preserved):** 50 sends per campaign per
   pass (`CAMPAIGN_BATCH_PER_SWEEP`). The VPS worker keeps the same batch
   size and the same ~60s poll interval as the central sweep, so a single
   tenant's send pace is unchanged by the move. A tenant's campaign still
   takes the same wall-clock time to drain; it just no longer competes
   with other tenants for pass slots.

2. **Resend account rate limits (new risk):** with the shared platform key,
   100 VPS workers sending at once could burst past Resend's account-level
   rate limit where the central sweep never did (it serialized all tenants
   through one pass). Mitigations, in order:
   - Keep the 60s poll interval and 50-send batch: worst-case aggregate
     burst is bounded by (migrated tenants x 50) per minute, but staggered
     poll starts (workers start at different times) spread it in practice.
   - Back off on Resend 429: on a rate-limit response, the worker pauses
     its drain loop with exponential backoff and retries the batch on the
     next pass. A 429 must NOT mark recipients failed (the claim already
     moved them to sent; the central code's rule applies: a send failure
     downgrades the claim, but a rate-limit retry is a transient pause,
     not a per-recipient failure).
   - If 429s become routine at scale, move to per-business Resend keys
     (above), which also splits the rate-limit budget per tenant.

3. **Per-business daily caps (gap, follow-up):** no per-business daily send
   cap exists in the central code today (pacing is only the 50-per-pass
   batch). The VPS worker does not invent one in this phase, but a daily
   cap is the natural next lever once sends are per-tenant: a
   `email_campaign_daily_sends` counter (business_id, date, count) checked
   before each batch, with the cap configurable per tier. Tracked as
   follow-up work, not a blocker.

## Authentication

The VPS worker authenticates to Supabase with the service role key, same
as chat-worker and aiflow-worker:

- `SUPABASE_URL` - central Supabase project URL
- `SUPABASE_SERVICE_ROLE_KEY` - service role key (bypasses RLS)
- `BUSINESS_ID` - this VPS's business; the worker ONLY sends campaigns
  for this ID
- `RESEND_API_KEY` - platform Resend key (see above)

All four are written to the VPS `.env` by `deploy-client.sh` at provision
time. They are NOT per-tenant scoped in this phase; the trust model
matches chat-worker (VPS is a trusted tenant environment).

## Deployment

Follows the existing fleet redeploy pattern:

1. **Service spec** in `src/lib/vps/vps-service-redeploy.ts`:
   ```ts
   "email-campaign-worker": {
     key: "email-campaign-worker",
     sourceDir: "vps/email-campaign-worker",
     destDir: "/opt/email-campaign-worker",
     container: "email-campaign-worker",
     // No healthPort: background worker, health via heartbeat rows
   }
   ```

2. **Redeploy route** in
   `src/app/api/admin/vps/[businessId]/redeploy-email-campaign-worker/route.ts`:
   ```ts
   return handleServiceRedeploy(request, ctx, serviceSpec("email-campaign-worker"));
   ```

3. **Fleet page** (`/admin/fleet`) already lists all tenants with active
   VPSs; the email-campaign-worker redeploy endpoint is called per-tenant
   like the other services (voice-bridge, chat-worker, aiflow-render).

4. **Provisioning** (`vps/scripts/deploy-client.sh`): add
   email-campaign-worker to the set of containers deployed for new
   tenants. The worker is lightweight (512m mem limit, polling loop +
   HTTPS client), so all tiers get it, including Starter (kvm1, 4GB),
   unlike aiflow-render which needs 1536m and is skipped on kvm1.

## Fallback strategy: what if a tenant's VPS is down?

If a tenant's VPS goes down, its campaigns stall (they don't block
others, but they don't send). Mitigations, in order of implementation:

1. **Heartbeat + central fallback (recommended):** The VPS worker upserts
   a heartbeat row (`email_campaign_worker_heartbeats`: business_id,
   last_seen_at) every 60s. A central sweeper (cron, or the central sweep
   itself) checks for tenants with stale heartbeats (>5 min) AND due or
   sending campaigns, then temporarily includes those tenants in the
   central sweep until the VPS worker resumes. Because recipient claims
   are atomic, the handoff cannot double-send.

2. **Stale-campaign reclaim:** campaigns stuck in `sending` with no
   progress are already safe: the next sweep pass (central or VPS)
   re-lists them and drains remaining pending recipients. No separate
   reclaim RPC is needed, unlike AiFlow's running-run reclaim, because
   campaign state lives in recipient rows, not in a claimed-run lease.

3. **Admin alerting:** a stale heartbeat for a tenant with due campaigns
   surfaces on that business's admin page (same per-tenant `system_logs`
   pattern used by other sweeps), so ops notices before the owner does.

## Migration path (coexistence)

Phased, no big-bang cutover:

1. **Phase 1 (this PR):** Scaffolding only. Worker builds and starts but
   does NOT promote campaigns or send mail. Central sweep handles all
   tenants.
2. **Phase 2:** Implement the send loop (port promotion, snapshot, and
   drain logic from `src/lib/campaigns/send.ts`, plus the branded-HTML,
   link-tracking, and open-pixel helpers it depends on, or extract them
   into a shared module the worker can import). Deploy to ONE opt-in
   tenant (HQ) with central-sweep exclusion for that tenant (the central
   sweep skips businesses flagged as VPS-migrated). Verify no duplicates,
   no drops, correct unsubscribe headers, and correct Resend message-id
   stamping.
3. **Phase 3:** Roll out tier by tier (Enterprise -> Standard -> Starter),
   watching Resend 429 rates as the migrated count grows.
4. **Phase 4:** After 2 weeks stable, the central sweep becomes the
   fallback-only path (stale-heartbeat tenants), or is retired entirely
   for migrated tenants.

## Resource sizing

The worker is lightweight (polling loop + HTTPS client, 512m cap).
Campaign cost is dominated by Resend sends and Supabase reads, not local
compute. Starter (kvm1, 4GB) can run it alongside voice-bridge and
chat-worker. Standard (kvm2, 8GB) and Enterprise get the same worker; if a
tenant's campaign volume grows, the lever is the per-pass batch and poll
interval, not VPS size. Key scaling property: adding tenants adds VPS
sender capacity linearly; central Supabase load grows only with campaign
count, not sender contention.

## What is NOT in this PR

- The send-loop implementation (Phase 2, the bulk of the work).
- The heartbeat table and central fallback sweeper.
- Central-sweep exclusion for migrated tenants.
- Per-business Resend keys and per-business daily caps (future hardening).
- Deploy-script integration (`vps/scripts/deploy-client.sh`).
- E2E test on a staging VPS before Phase 2 rollout.
