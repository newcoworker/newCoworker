# Per-tenant Outreach (Prospecting) worker (VPS service)

## Status: Phase 1 execution port (PR #2142)

Pacing-gate evaluation only. The worker ticks every 5 minutes (matching the
central pg_cron cadence), evaluates the outbound gate for its tenant, and
logs the decision. **It sends nothing, reads no database, and holds no
secrets.** Foundation port: `src/gates.mjs` ports the pure decision logic
from the central sweep, with tests (`npm test` in this directory).
See `EXECUTION_PORT_PLAN.md` for the full port plan and what each later
phase adds. Layout additions over the scoping skeleton:

- `worker.mjs` — tick loop, gate evaluation, structured JSON logs.
- `src/gates.mjs` — pure pacing gates (send window, daily allowance,
  follow-up windows, draft budget). No I/O.
- `src/gates.test.mjs` — `node:test` tests for the gates.
- `EXECUTION_PORT_PLAN.md` — inventory, port strategy, phased plan, testing
  strategy, and what stays central.

Run (Phase 1):

```sh
BUSINESS_ID=<uuid> OUTREACH_MODE=auto BUSINESS_TIMEZONE=America/Phoenix \
  SEND_WINDOW_START_HOUR=9 SEND_WINDOW_END_HOUR=17 DAILY_CAP=12 \
  node worker.mjs
```

Without `BUSINESS_ID` the worker refuses to start: an unscoped outreach
worker must never exist, because the scope is the whole point.
Redeploy route: `POST /api/admin/vps/:businessId/redeploy-outreach-worker`
(admin only, same thin-wrapper pattern as chat-worker). Provisioning via
`vps/scripts/deploy-client.sh` is follow-up work; see the plan.


## Problem

Prospecting outreach runs centrally: pg_cron every 5 minutes hits the Edge
function `supabase/functions/outreach-sweep`, which forwards to
`POST /api/internal/outreach-sweep`, which runs `processOutreachSweep()` in
`src/lib/outreach/sweep.ts`. That one pass iterates **every** business with
Prospecting switched on (`listActiveOutreachSettings`, paginated 200 at a
time) and, per business, runs four phases: discover, draft, send, follow-up.

One tenant's outreach volume therefore delays every other tenant's outreach
in the same pass. A tenant with a large daily cap, a big discovery backlog,
or a slow mailbox connection stretches the shared pass (the route declares a
150s `maxDuration`, and the Edge bridge 504s at 150s), so tenants later in
the page order get their sends and follow-ups late or not at all on that
tick. This is the same shared-queue starvation shape as the AiFlow incident
of Oct 28, 2026 (Brett's 671-run backlog blocking other tenants), and the
same fix applies: move the work to the tenant's own VPS, scoped to that
tenant's `business_id`.

This service follows the pattern established by the AiFlow VPS worker
(PR #2131, scaffolding) and the chat-worker service: one lightweight
container per VPS, no HTTP surface, health via Supabase heartbeat rows.

## Architecture

### Current (central sweep)

```
pg_cron (every 5 min)
  -> Edge outreach-sweep
  -> POST /api/internal/outreach-sweep
  -> processOutreachSweep()
       -> listActiveOutreachSettings()  [ALL tenants, page size 200]
       -> for each business: DISCOVER -> DRAFT -> SEND -> FOLLOW-UP
```

One pass, all tenants. A slow or large tenant delays everyone after it.

### Proposed (per-tenant VPS workers)

```
Tenant A VPS (outreach-worker container)
  -> load A's outreach_settings only
  -> DISCOVER -> DRAFT -> SEND -> FOLLOW-UP for A only

Tenant B VPS (outreach-worker container)
  -> load B's outreach_settings only
  -> DISCOVER -> DRAFT -> SEND -> FOLLOW-UP for B only

... (one worker per VPS, one VPS per business)
```

No shared pass. No cross-tenant delay. Adding a tenant adds a VPS with its
own outreach capacity; central load does not grow. The central sweep stays
as the fallback for tenants that have not migrated (see Migration path).

## The four phases (what moves, unchanged in behavior)

The VPS worker runs the same four phases the central sweep runs today
(`src/lib/outreach/sweep.ts`), but for exactly one business. Behavior,
caps, windows, and compliance rules do not change; only where the code
runs changes.

### 1. DISCOVER (once per UTC day)

Places queries built from the tenant's own targeting, filtered to prospects
worth probing, filed as ledger rows. Discovery runs once per business per
UTC day; the claim (`claimDiscoveryRun`) must be scoped to this worker's
`business_id` so two workers can never discover for the same tenant, and
so a worker never discovers for another tenant.

Per-tier query budgets (`placesQueriesPerDayForTier`) are unchanged: the
tier still caps how much discovery a tenant gets per day. The VPS move does
not raise any tenant's budget; it only stops tenants from sharing a pass.

### 2. DRAFT

Probe each new prospect (site probe, hours findings), find an address,
compose the pitch (Gemini polish). Draft budget is unchanged:
`max(DRAFT_BUDGET_MIN, daily_cap * DRAFT_BUDGET_MULTIPLIER)`. Manual mode
stops here and waits for the owner, exactly as today.

### 3. SEND (auto only, inside the window, under the cap)

Send from the tenant's own mailbox (owner mailbox OAuth connection, or the
tenant's mailbox connection via `sendFromMailboxConnection` /
`sendFromOwnerMailbox`), then hand the prospect to the tenant's AiFlow for
filing and the owner brief.

Two gates, both enforced by the VPS worker exactly as the central sweep
enforces them today:

- **Weekday send window** (`isWithinSendWindow` in
  `src/lib/outreach/compliance.ts`): Mon-Fri only, in the tenant's own
  timezone, between `startHour` and `endHour`. Weekends never send. The
  worker checks the window on every tick; the 5-minute tick cadence is NOT
  the sending pace, it only means a business entering its window starts
  promptly.
- **Daily cap**: sends today counted via `countProspectsSentSince` since
  the UTC day start (`utcDayStartIso`); sending stops at the cap. Follow-up
  sends count against the same cap.

**Compliance is structural, not copy.** The pitch carries a legally
required unsubscribe link and postal address, and the send lives in code
rather than in a flow's `send_email` step precisely so an owner cannot
delete the footer by editing flow copy. The VPS worker must preserve this:
it composes and sends in code (same as today) and must NOT delegate the
send to a flow step. `sent_at` remains evidence (a provider message id
came back), not an inference.

### 4. FOLLOW-UP

Two later touches for prospects who went quiet: a day-3 bump (no booking
link, unique subject) then a day-10 last bump (booking link on when the
tenant has one), capped at `FOLLOWUP_BATCH` per pass. Already-nudged rows
from the old day-5 path skip the first slot and can still get day-10.
Follow-ups are claimed via `claimProspectFollowup`, scoped to this
business. ANY reply cancels follow-ups; a real opt-out suppresses the
prospect permanently (see `scanOutreachInboxReplies` / `opt-out.ts`).
The VPS worker scans only its own tenant's mailbox for outreach replies.

## Claim scoping

Unlike AiFlow runs (leased from a shared queue via `claim_ai_flow_runs`),
outreach state lives in per-business rows: `outreach_settings` (one row per
business), `outreach_prospects` (rows carry `business_id`), and claim
helpers (`claimDiscoveryRun`, `claimProspectFollowup`,
`tryTransitionProspect`). Scoping is therefore a filter + guard, not a
new queue:

```sql
-- Every prospect/settings query the worker runs adds:
--   where business_id = $OWN_BUSINESS_ID
--
-- Claim helpers gain a business_id guard, e.g.:
--   claimDiscoveryRun(p_business_id)  -- only claims a discovery run for
--                                      -- that business, and only if none
--                                      -- exists for it today (UTC)
--   claimProspectFollowup(p_business_id, ...)
--   tryTransitionProspect(..., p_business_id)  -- refuses a transition
--                                      -- whose row belongs to another tenant
```

The VPS worker passes its own `BUSINESS_ID` on every query and claim. It
never calls `listActiveOutreachSettings` (the cross-tenant list); it loads
its own settings row directly. The central sweep keeps calling the
cross-tenant list, but only for tenants that have not migrated (see
Migration path).

The key invariant: **a VPS worker can only read, claim, transition, or
send for rows whose `business_id` equals its own `BUSINESS_ID`.** A bug
that dropped the filter would be a cross-tenant data leak, so the
follow-up implementation PRs must add tests asserting the filter on every
query path, and the business_id guard on the claim helpers must be
enforced in the database function, not just in worker code.

## Channel handling

Outreach today is primarily **email**: pitches, bumps, and last bumps go
out from the tenant's own mailbox via its OAuth/mailbox connection, and
replies are scanned in that same mailbox. SMS and other channels are not
part of the prospecting sweep's send path today; if a channel is added to
the sweep later, it moves with the worker under the same rule: the worker
sends only through its own tenant's connected accounts, and per-channel
caps/windows (if any) are enforced in the worker before sending.

What does NOT move: the tenant's AiFlow that owns everything after the
send (filing, owner brief, downstream follow-up flows). The sweep hands
the prospect to that flow after sending; the flow still runs wherever
AiFlow runs run (central worker today, VPS aiflow-worker after that
migration). The outreach worker only owns discover/draft/send/follow-up.

## Authentication

The VPS worker authenticates to Supabase with the service role key, same
as chat-worker and the AiFlow VPS worker:

- `SUPABASE_URL` - central Supabase project URL
- `SUPABASE_SERVICE_ROLE_KEY` - service role key (bypasses RLS)
- `BUSINESS_ID` - this VPS's business; the worker ONLY sends outreach for
  this ID

The service role key is written to the VPS `.env` by `deploy-client.sh`
at provision time, same as chat-worker's env. It is NOT per-tenant scoped:
the worker could theoretically query another tenant's rows if it passed a
different business_id, but it never does (BUSINESS_ID is fixed at deploy
time, and the claim guards above enforce it database-side). A future
hardening step could issue per-tenant scoped keys, but the trust model
here matches chat-worker (VPS is a trusted tenant environment).

Mailbox access uses the tenant's existing OAuth/mailbox connections
(`getWorkspaceOAuthConnection`, `resolveEmailConnection`), unchanged.
The VPS worker needs the same connection credentials the central sweep
uses today; no new mailbox auth flow is introduced by this move.

## Deployment

Follows the existing fleet redeploy pattern:

1. **Service spec** in `src/lib/vps/vps-service-redeploy.ts`:
   ```ts
   "outreach-worker": {
     key: "outreach-worker",
     sourceDir: "vps/outreach-worker",
     destDir: "/opt/outreach-worker",
     container: "outreach-worker",
     // No healthPort: background worker, health via heartbeat rows
   }
   ```

2. **Redeploy route** in
   `src/app/api/admin/vps/[businessId]/redeploy-outreach-worker/route.ts`:
   ```ts
   return handleServiceRedeploy(request, ctx, serviceSpec("outreach-worker"));
   ```

3. **Fleet page** (`/admin/fleet`) already lists all tenants with active
   VPSs; the outreach-worker redeploy endpoint is called per-tenant like
   the other services (voice-bridge, chat-worker, aiflow-render).

4. **Provisioning** (`vps/scripts/deploy-client.sh`): add outreach-worker
   to the set of containers deployed for new tenants. The worker is
   lightweight (512m mem limit, I/O-bound: Places/Gemini/mailbox API
   calls, no local Chromium, no Rowboat dependency), so all tiers get it,
   including Starter (kvm1) - unlike aiflow-render, which is skipped on
   kvm1.

## Fallback strategy: what if a tenant's VPS is down?

If a tenant's VPS goes down, its outreach stalls (it doesn't block
others, but discovery, sends, and follow-ups stop for that tenant).
Mitigations, in order of implementation:

1. **Heartbeat + central fallback (recommended):** The VPS worker upserts
   a heartbeat row (`outreach_worker_heartbeats`: business_id,
   last_seen_at) every 60s. A central sweeper (cron, or the outreach
   sweep itself) checks for migrated tenants with stale heartbeats
   (>5 min) and temporarily includes them in the central sweep's pass
   until the VPS worker resumes. The central pass must skip tenants with
   fresh heartbeats, or sends double (see Migration path step 2).
2. **Stale-claim reclaim:** Discovery and follow-up claims held by a dead
   worker must expire back to unclaimed so the fallback pass can pick
   them up. The claim helpers should carry a lease timeout (same pattern
   as AiFlow's `reclaim_stale_ai_flow_runs` 15-minute window).
3. **Admin alerting:** A stale heartbeat for a migrated tenant surfaces
   on that business's admin page (system_logs row), so ops notices a
   dead outreach worker before the tenant does.

Note the failure mode that matters most for outreach: a missed send
window is not retried the same day (the window is Mon-Fri, startHour to
endHour, and the daily cap is per UTC day). A VPS outage during a
tenant's window loses that day's sends; the fallback sweeper's job is to
catch the outage within minutes, not hours, so the window is not lost.

## Migration path (coexistence, no big-bang cutover)

Phased, so the central sweep and VPS workers never both send for the same
tenant on the same tick:

1. **Phase 1 (this PR): Scaffolding only.** Worker builds and starts but
   does NOT discover, draft, send, or follow up. Central sweep handles
   all tenants, unchanged.
2. **Phase 2: Implement the pass, deploy to ONE opt-in tenant (HQ).**
   Port the four phases from `src/lib/outreach/sweep.ts` (or extract a
   shared module the central route and the worker both call). Add the
   business_id guards to the claim helpers. Add the central sweep's
   migrated-tenant exclusion: the central pass skips any business with a
   fresh outreach-worker heartbeat, so only one sender exists per tenant.
   Verify on HQ: no duplicate sends, no dropped prospects, no missed
   windows, caps and compliance footer intact.
3. **Phase 3: Roll out tier by tier** (Enterprise, then Standard, then
   Starter), watching heartbeat staleness and central fallback pickups.
4. **Phase 4: After 2 weeks stable, retire the central pass** for
   migrated tenants (keep the fallback sweeper only, or retire the
   central sweep entirely once every tenant has a VPS worker).

## Resource sizing

The worker is lightweight (polling loop + HTTP client, 512m cap). The
cost of a pass is dominated by external API calls (Places, Gemini,
mailbox providers), not local compute. Starter (kvm1, 4GB) can run it
alongside voice-bridge and chat-worker. Standard (kvm2, 8GB) and
Enterprise get higher daily caps by tier (existing tier rules, unchanged)
but no extra worker resources are needed: the cap, not the VPS, is the
throttle. Key scaling property: adding tenants adds VPS capacity
linearly; central Supabase load grows only with prospect row count, not
with pass contention.

## Open questions (for follow-up PRs, not this scoping PR)

- Should the worker share code with `src/lib/outreach/*` via an extracted
  module, or port the four phases to standalone `.mjs`? Sharing avoids
  drift; porting avoids shipping the whole Next.js dependency tree to
  the VPS. The aiflow-worker faces the same choice for its step handlers.
- Heartbeat table name: `outreach_worker_heartbeats` (new) vs. a shared
  `vps_worker_heartbeats` table with a `service` column covering
  aiflow-worker, outreach-worker, and future VPS workers. Shared is
  cleaner if the other VPS worker PRs agree.
- Central fallback sweeper: extend the existing outreach sweep with a
  stale-heartbeat check, or a separate sweeper function? Extending keeps
  one pass; separating keeps the fallback logic isolated.
