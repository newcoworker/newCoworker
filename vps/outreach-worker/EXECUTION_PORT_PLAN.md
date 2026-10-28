# Outreach execution port plan: central sweep → per-tenant VPS worker

## Goal

Move Prospecting outreach off the central sweep and onto each tenant's own
VPS, so one tenant's prospecting volume can never delay another tenant's.
This is the execution follow-up to the outreach-worker scoping PR: the
scoping PR adds the service skeleton, this plan covers porting the actual
sending behavior.

**This PR implements Phase 1 only** (gates + skeleton). Phases 2-5 are
follow-up PRs. Nothing here changes central behavior or touches production
data.

## 1. What the central sweep does today

Call chain: pg_cron (every 5 min) → Edge `outreach-sweep`
(`supabase/functions/outreach-sweep/index.ts`, a thin auth + forward bridge)
→ `POST /api/internal/outreach-sweep` (`src/app/api/internal/outreach-sweep/route.ts`,
`maxDuration = 150`) → `processOutreachSweep()` in `src/lib/outreach/sweep.ts`
(2,154 lines).

`processOutreachSweep` pages all active tenants
(`listActiveOutreachSettings`, page size 200, up to 50 pages) and runs
`sweepBusiness` per tenant. Per-business failures are collected and the pass
continues, so one tenant's expired Places key cannot stop everyone else's
outreach. That failure isolation is per-business, but the *queue* is shared:
a tenant with a large backlog still consumes the central pass's time and the
150s budget.

One pass per tenant, in order (`sweepBusiness`):

| Phase | Runs when | What it does |
|---|---|---|
| Inbox reply scan | Always, even manual mode and outside the window | Reads the sending mailbox for replies; records opt-outs so a person who asked to be removed is never followed up. |
| Discover | Always (once per UTC day, atomically claimed) | Places queries from the tenant's targeting, filtered to prospects worth probing, filed as ledger rows. |
| Draft | Always | Probes each new prospect's site, finds an address, composes the pitch (Gemini polish). Manual mode stops here and waits for the owner. |
| Reconcile contacted | Always (read + tag only, never sends) | Moves emailed prospects to the Contacted stage once the outreach flow files them as contacts (~1 min after send). |
| Send (first pitches) | Auto mode, inside window, under cap, mailbox connected | Sends drafted pitches from the tenant's own mailbox, then hands each prospect to the tenant's AiFlow for filing and the owner brief. |
| Follow-up | Auto mode, inside window, leftover allowance, max 5 per pass | Day-3 bump (no booking link, unique subject), then day-10 last bump (link on when the tenant has one). |

### Correction to the scoping brief: outreach sends are email-only

The scoping brief described "email/SMS/other channels." The code sends
**email only**. SMS follow-up happens later via the AiFlow handoff, not in
this sweep. The port therefore has one send channel to reproduce, not three.

### Channels and sending path

- Sends leave from the tenant's **own connected mailbox** (Google or
  Microsoft OAuth via the workspace connection, Nango transport) or the owner
  mailbox fallback, with an optional verified send-as alias.
- The pitch carries a **legally required unsubscribe link and postal
  address**. The footer is structural (composed in code, not owner-editable
  copy) so an owner cannot delete it by accident. The send lives in code
  rather than in a flow's `send_email` step for exactly this reason.
- After a send, the prospect is handed to the tenant's AiFlow
  (`processWebhookFlowEvent`, source `PROSPECT_OUTREACH_SOURCE`) for filing
  and the owner brief. The flow still owns everything after the send.
- Sends are logged to `email_log` (best-effort; a logging failure must not
  make the ledger claim the mail did not go).

### Pacing and compliance gates (the safety-critical part)

- **Eligibility:** Prospecting requires Standard or Enterprise
  (`prospectingAllowedForTier`). A downgraded tenant stops spending
  Places/AI/mail until they upgrade again; settings are left alone.
- **Postal address:** the DB refuses a non-off mode without a postal address
  unless `postal_address_exempt` (Enterprise, or HQ) is set; exempt tenants
  fall back to the business profile address.
- **Send window:** weekdays only (Mon-Fri), `send_window_start_hour` to
  `send_window_end_hour` in the business's timezone (`businesses.timezone`,
  IANA; invalid zones fall back to UTC). Start inclusive, end exclusive.
- **Daily cap:** `daily_cap` (default 12) per UTC day. **One allowance shared
  by first pitches and follow-ups**: a nudge is a cold email too.
  `allowance = daily_cap - sentToday - nudgedToday`.
- **Follow-up batch:** at most 5 nudges per pass (`FOLLOWUP_BATCH`).
- **Draft budget:** `max(daily_cap * 2, 4)` prospects probed per pass.
- **Discovery cadence:** once per UTC day per business, atomically claimed
  (`claimDiscoveryRun`: the `last_discovery_at` update only wins when the
  previous run is null or before today). Places queries per run: 6 for
  Standard, 12 for Enterprise, rotated by day index.
- **Follow-up windows:** day-3 bump, day-10 last bump, stale after 21 days.
  Follow-up claims are atomic on the stamp column (`claimProspectFollowup`:
  the UPDATE only wins when the stamp is still null), because the row stays
  `sent` either way and a status check alone would let two overlapping
  passes both send.
- **First-pitch claim:** the `drafted → sent` status transition
  (`tryTransitionProspect`) guards on status, which is enough for the first
  pitch.
- **Send failure handling:** a draft missing its address or pitch text is
  recorded as failed, never sent blank. A blank cold email is worse than
  none, and a silent fallback would hide whatever produced the bad row.

### Key modules and their portability

| Module | Lines | Role | Portability |
|---|---|---|---|
| `src/lib/outreach/sweep.ts` | 2,154 | Pass orchestration, all phases | Needs rewrite: heavy `@/lib` coupling |
| `src/lib/outreach/db.ts` | 1,069 | Ledger reads/writes, atomic claims | Adapter: same queries via `@supabase/supabase-js` service client |
| `src/lib/outreach/compliance.ts` | 182 | Window, unsubscribe HMAC, postal rules | **Pure: ported verbatim as `src/gates.mjs` (this PR)** |
| `src/lib/outreach/followup.ts` | 169 | Due windows, subjects, claim release | Pure windows ported; subjects port with the send phase |
| `src/lib/outreach/discover.ts` | 256 | Places search, query rotation, domain normalize | Mostly pure; Places HTTP call needs a key, no app coupling |
| `src/lib/outreach/probe.ts` | 393 | Site probe, hours findings | HTTP + HTML parsing; portable with a fetch client |
| `src/lib/outreach/compose.ts` | 390 | Pitch assembly, Gemini polish | Portable; Gemini call needs a key |
| `src/lib/outreach/inbound-reply.ts` | 379 | Reply scan, unsubscribe handling | Needs mailbox read access (see secrets) |
| `src/lib/outreach/engagement.ts` | 377 | Engaged-prospect detection | DB reads; portable via adapter |
| `src/lib/outreach/owner.ts` | 509 | Owner surface (Send button, drafts) | **Stays central**: owner-facing UI actions, not sweep work |
| `src/lib/outreach/bounce.ts`, `opt-out.ts`, `suppress.ts`, `reply.ts`, `send-as.ts`, `stats.ts` | ~700 | Bounce/opt-out/suppression bookkeeping | Portable via adapter; wire in with the send phase |

The sweep's hard couplings to the Next.js app are: `createSupabaseServiceClient`
(`@/lib/supabase/server`), the owner-mailbox senders (`@/lib/email/owner-mailbox`,
Nango workspace connections), `processWebhookFlowEvent` (in-process AiFlow
handoff), `recordSystemLog`, and `fireLifecycleStage`. Each needs an adapter
or an HTTP boundary in the VPS worker (see §3).

## 2. Port strategy (recommended)

**Node.js port of the sweep phases into `vps/outreach-worker`, reusing the
pure modules verbatim and adapting the coupled parts.** Rationale:

- The worker is already Node (chat-worker precedent, Node 24 image), and the
  sweep is Node code (`node:crypto`, Next.js runtime). Porting to Node keeps
  one runtime and one language across the worker fleet.
- **Not Deno on the VPS:** the sweep's value is in the Next.js app's email,
  Places, and Gemini clients; running Deno would still require porting those
  clients, and it would make the worker fleet two runtimes for no gain.
- **Not a shared module:** the pure modules (compliance, followup windows,
  discover helpers) are already effectively shared by verbatim port with
  tests proving equivalence. Extracting a shared package both runtimes import
  adds versioning and deploy coupling; the verbatim-port-with-tests approach
  gives the same guarantee with less machinery. If a third consumer appears,
  revisit.
- **Adapter, not rewrite, for data access:** the ledger queries in `db.ts`
  are plain Supabase queries. The VPS worker uses `@supabase/supabase-js`
  with the service role key and re-implements the same queries filtered by
  its own `BUSINESS_ID`. The atomic-claim pattern (conditional UPDATE that
  only wins when the guard still holds) ports unchanged and is what prevents
  double-sends during migration.

## 3. Secrets and trust decisions (need review before Phase 3)

1. **Supabase service role key on the VPS.** Same trust model as
   chat-worker: the worker is deployed to a trusted tenant environment and
   only touches its own `business_id` (fixed at deploy time). Acceptable.
2. **Mailbox OAuth tokens.** The central sweep resolves the tenant's mailbox
   connection via Nango and sends through Google/Microsoft APIs. The VPS
   worker needs the same capability. Options, in order of preference:
   - (a) VPS worker fetches the connection and sends directly (tokens are
     stored encrypted in Supabase; decryption needs
     `INTEGRATIONS_ENCRYPTION_KEY` on the VPS). Same trust model as (1),
     but widens what a compromised VPS can do. Needs a security review.
   - (b) VPS worker calls a central, authenticated send endpoint per
     prospect (central becomes a thin synchronous send proxy: no queue, no
     starvation, since it holds no backlog). Keeps tokens central at the
     cost of a central hop per send. This is the safe default if (a) is not
     approved.
   - Decide in the Phase 3 PR; do not ship sends until this is decided.
3. **Unsubscribe HMAC secret.** The unsubscribe token is
   `HMAC(INTEGRATIONS_ENCRYPTION_KEY || SUPABASE_SERVICE_ROLE_KEY,
   "outreach-unsub:{business}:{prospect}")`. If the VPS worker composes
   pitches, it needs one of those secrets to mint valid unsubscribe links.
   Same review as (2); option (b) avoids it if composing stays central, but
   composing on the VPS is the point of the port, so expect (a) with review.
4. **Google Places + Gemini keys.** Per-tenant rate limits are enforced by
   the query rotation and draft budget, not by key secrecy. Keys on the VPS
   are acceptable under the same trust model, with per-key usage alerting.

## 4. Phased plan

### Phase 1 — Gates + skeleton (this PR)

- `src/gates.mjs`: verbatim port of the pacing gates (window, weekday rule,
  UTC day, shared daily allowance, follow-up batch, draft budget, follow-up
  due windows, full outbound gate in central order).
- `src/gates.test.mjs`: 12 tests proving equivalence with the central code.
- `worker.mjs`: 5-minute tick loop, gate evaluation, structured logs.
  Sends disabled, no database reads, no secrets. Refuses to start without
  `BUSINESS_ID`.
- Service spec + redeploy route (same pattern as chat-worker).

### Phase 2 — Read-only phases in shadow mode

- Add the Supabase adapter: settings read, prospect reads, `claimDiscoveryRun`
  (kept central-owned in this phase: the VPS worker only *reads* discovery
  state and logs what it would discover).
- Port discover + draft (Places rotation, site probe, pitch compose) in
  shadow mode on one pilot tenant: the VPS worker computes drafts, the
  central sweep still sends. Diff VPS-computed drafts against central drafts
  for one week; zero material diffs required to proceed.
- Deliverable: shadow-mode report, not a behavior change.

### Phase 3 — Send phase for one pilot tenant (the risky one)

- Decide the mailbox secret question (§3.2) first.
- Port `sendForBusiness` + `deliverPitch` + `handOffToFlow` (AiFlow handoff
  via the central webhook endpoint, not in-process, until the AiFlow VPS
  worker lands).
- Central exclusion: a follow-up migration adds
  `outreach_settings.vps_worker_enabled` (default false). The central sweep
  skips businesses with the flag on; the VPS worker only runs when the flag
  is on for its business. Without the flag, both sides could send the same
  prospect: the status-transition and stamp claims make a double-send
  unlikely but the flag makes it impossible.
- Pilot on HQ only, one week, with send counts reconciled daily against the
  central ledger. Rollback = flip the flag off; the central sweep resumes
  on the next tick (its phases are idempotent).

### Phase 4 — Follow-up, reconcile, inbox scan

- Port `nudgeForBusiness` (day-3/day-10, stamp claims, batch cap),
  `reconcileContactedForBusiness`, and the inbox reply scan (opt-outs must
  never wait on a send phase: they run always, as in the central sweep).
- Same pilot-then-rollout pattern as Phase 3.

### Phase 5 — Rollout and central retirement

- Roll out tier by tier (Enterprise → Standard; Starter cannot use
  Prospecting, so it never gets the worker).
- After two weeks stable on all migrated tenants, the central sweep becomes
  the fallback only: it processes businesses without the flag, plus any
  business whose VPS worker heartbeat is stale (same heartbeat + sweeper
  pattern as the AiFlow worker follow-up). Full retirement of the central
  pass is a separate decision, not part of this plan.

## 5. Testing strategy

- **Unit (this PR):** gates equivalence tests. Any divergence between this
  port and `compliance.ts` / `sweep.ts` / `followup.ts` is a bug in one of
  them.
- **Golden (Phase 2):** fixture prospects run through both the central
  phases and the VPS phases; outputs (drafts, subjects, footers, windows)
  must match byte-for-byte except timestamps.
- **Shadow diff (Phase 2):** one pilot tenant, one week, VPS-computed vs
  central-computed drafts compared daily.
- **Pilot reconciliation (Phases 3-4):** daily send/nudge counts from the VPS
  worker logs vs the central ledger (`outreach_prospects` statuses,
  `email_log`). Zero sends outside the window, zero over-cap sends, zero
  double-sends (a prospect with two `sent_at` stamps or two follow-up stamps
  for the same step is a stop-ship).
- **Rollback test:** flipping `vps_worker_enabled` off mid-day must resume
  central sending on the next tick with no lost or duplicated prospects
  (idempotent phases make this true; test it on staging before the pilot).

## 6. What stays central

- **Webhook ingestion and the unsubscribe endpoint.** Public HTTP stays on
  the central app; the VPS never exposes a public endpoint.
- **Owner surface** (`owner.ts`: Send button, draft editing, prospect board).
  Owner actions are interactive, not sweep work.
- **Billing and tier gates.** `prospectingAllowedForTier` is evaluated from
  the business row, which the VPS worker reads; the billing system itself
  stays central.
- **Central sweep as fallback.** It keeps processing unmigrated tenants and,
  after Phase 5, any tenant whose VPS worker heartbeat goes stale.
- **Cron watchdog.** The sweep-fleet health check needs a central view and
  stays central.

## 7. Open questions for follow-up PRs

1. Mailbox secret decision (§3.2): direct send from VPS vs central send proxy.
2. `vps_worker_enabled` flag migration and central-skip logic (Phase 3).
3. Heartbeat table + fallback sweeper for outreach (same pattern as AiFlow;
   may share the sweeper with a per-worker-type column).
4. `deploy-client.sh` integration so new Prospecting tenants get the worker
   automatically (all tiers that allow Prospecting: Standard, Enterprise).
5. Places/Gemini key distribution and per-key usage alerting for VPS workers.
