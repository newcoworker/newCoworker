# Email campaign execution port plan (VPS worker, Phase 2)

## Status

- **Scoping PR:** `vps/email-campaign-worker/` scaffolding (Dockerfile,
  docker-compose, worker.mjs poll loop, README with the full service
  design). The scaffold does NOT send mail.
- **This PR:** the execution-port design (this document) plus one
  foundation module with tests: `lib/resend-backoff.mjs`, the Resend
  rate-limit handling the VPS move newly requires.
- **Not in this PR:** the send-loop port itself, the heartbeat table,
  the central-sweep exclusion, deploy-script integration, per-business
  Resend keys, per-business daily caps. Those are separate follow-ups.

## What the central code does today (inventory)

Source of truth: `src/lib/campaigns/send.ts` (`processCampaignSweep`,
per-minute via pg_cron -> Edge `email-campaign-sweep` ->
`POST /api/internal/email-campaign-sweep`), plus `src/lib/campaigns/db.ts`.

One pass, in order:

1. **Promotion (claim-first).** `listDueScheduledCampaigns`: scheduled
   campaigns with `send_at <= now()`, ordered by `send_at`, LIMIT 20.
   For each: tier-gate first (`marketingAutomationAllowedForTier`); a
   KNOWN-blocked tier unschedules the campaign back to draft with
   `send_at` cleared (downgrade-safe, and head-of-line-safe: a
   permanently-due row would otherwise occupy the page forever). Then
   the guarded `scheduled -> sending` transition is the single-writer
   lock; only the claim winner snapshots.
2. **Audience snapshot.** Contacts of the business, type customer,
   with an email, not marketing-unsubscribed, oldest-first, scan cap
   5000 (`CAMPAIGN_AUDIENCE_SCAN_LIMIT`), filtered by
   `selectCampaignAudience` (audience tag, exclude tag, include-closed,
   pipeline boards), capped at 2000 recipients
   (`CAMPAIGN_MAX_RECIPIENTS`), inserted into
   `email_campaign_recipients`. A re-snapshot first deletes UNSENT rows
   so stale pendings for since-unsubscribed / since-untagged contacts
   never survive. A `sending` campaign with NULL `snapshotted_at`
   (crash between claim and snapshot) is re-snapshotted, never
   completed empty.
3. **Drain.** `listSendingCampaigns` (LIMIT 20), 50 pending recipients
   per campaign per pass (`CAMPAIGN_BATCH_PER_SWEEP`). Per recipient:
   - Atomic claim `pending -> sent` BEFORE the send, conditional on
     `status = 'pending'`. An overlapping sweep loses the claim and
     skips: nobody gets the campaign twice. At-most-once bias is
     deliberate for marketing mail (a duplicate is a spam complaint).
   - Last-mile suppression re-check (unsubscribed after the snapshot
     -> `skipped`).
   - Per-recipient short links (`trackCampaignLinks`; a tracking
     failure leaves owner URLs in place, send still goes out).
   - Open-pixel code assignment + branded HTML build
     (`buildBrandedEmailHtml`, `campaignBodyBlocks`, open pixel URL).
   - Send via Resend (`sendOwnerEmail`, shared platform
     `RESEND_API_KEY`), FROM the tenant AI mailbox address, Reply-To
     the owner email, RFC 8058 one-click unsubscribe headers + footer
     pointing at the per-contact unsubscribe URL (HMAC token over
     business + contact ids).
   - Stamp the Resend message id on the recipient row. A missing id or
     failed stamp after an accepted send must NOT downgrade the
     recipient (the mail already went out; log it for backfill).
   - A send failure downgrades the claim to `failed` with the message
     (truncated to 300 chars); the downgrade itself is guarded so a
     failed downgrade is logged loudly, never silent.
   - Counters are re-derived from recipient rows after each batch
     (immune to concurrent-sweep read-modify-write drift).
4. **Completion.** A `sending` campaign with no pending recipients
   left moves to `sent` with freshly derived counters, via the guarded
   transition (a racing sweep's completion is theirs to report).

### Dependency inventory (what a port must carry)

| Piece | File | Portability |
|---|---|---|
| Promotion / drain orchestration | `send.ts` `processCampaignSweep` | Needs Supabase + all below; the port target |
| List / claim / transition queries | `campaigns/db.ts` | Supabase JS client calls; portable as-is to Node with `@supabase/supabase-js` (the worker already depends on it) |
| Audience filter | `campaigns/filter.ts` | **Pure**, but imports pipeline stages from `supabase/functions/_shared/pipelines/stages` (one vendored dependency to carry) |
| Link tracking | `campaigns/links.ts` | DB-backed (short-link rows); portable with Supabase client |
| Open tracking | `campaigns/opens.ts` | DB-backed (open-code rows); portable with Supabase client |
| Branded HTML | `email/branded-html.ts` | Pure HTML builders; one import (`@/lib/marketing/site-url`) to inline or parameterize |
| Tenant mailbox | `email/tenant-mailbox.ts` | DB-backed (mailbox row lookup/creation); portable with Supabase client |
| Resend send | `email/client.ts` `sendOwnerEmail` | Uses the `resend` npm package; portable, but the worker must add the `resend` dependency |
| Tier gating | `plans/marketing-automation.ts` | Pure tier check given the business row; portable |
| Unsubscribe token | `send.ts` (HMAC, `node:crypto`) | Pure; **secret caution**: the token key is `INTEGRATIONS_ENCRYPTION_KEY` (fallback: service role key). The VPS `.env` must carry the same key or every outstanding unsubscribe link breaks on migration. This is a migration checklist item, not a code change. |

Unlike the AiFlow worker (Deno Edge Function -> Node port), the
campaign code is already Node.js/TypeScript. The port is not a language
rewrite; it is a **dependency extraction**: the worker container is
standalone (no `@/` alias, no Next.js runtime), so each module above
must be vendored or extracted into a form the container can import.
That is smaller than the AiFlow port but still the bulk of Phase 2.

## Dependency ordering (read before building on this PR)

On `main` today, the central list queries have **no business filter**:
`listDueScheduledCampaigns(nowIso, client?)` and
`listSendingCampaigns(client?)` select across all businesses, and the
central route takes no `businessId` body. The business-filter follow-up
(sibling PR) adds that scoping first. Phase 2 implementation order:

1. Business-filter PR (sibling, in progress) — route + db queries
   accept `businessId`.
2. This PR — design + backoff foundation (no central behavior change).
3. Heartbeat table + central fallback sweeper (separate follow-up).
4. Phase 2 send-loop port (below), gated on (1) and (3).
5. Central-sweep exclusion for migrated tenants (so only one worker
   drains each campaign; correctness already holds via atomic claims,
   but pace would otherwise double to 100/pass).

## Port strategy (recommended)

Two paths were considered. The recommendation is **both, in order**:

### Path A (first): thin worker — VPS kicks the central route, scoped

The VPS worker's poll loop POSTs to the central internal route with
`{ businessId }` (once the business-filter PR lands) using
`INTERNAL_CRON_SECRET`. The central route runs the existing,
battle-tested `processCampaignSweep` scoped to that tenant.

- **Solves the starvation problem immediately**: each tenant gets its
  own invocation and its own 150s budget, instead of sharing one pass
  across all tenants. No execution code is ported, so no send-behavior
  risk.
- **Does not move compute off Vercel**: the work still runs centrally,
  just scoped per tenant. Vercel function time grows with tenant
  count (one invocation per tenant per minute), but each invocation is
  small and the per-tenant isolation is what matters for correctness
  of delivery timing.
- **Fallback is free**: if the VPS worker dies, the central pg_cron
  sweep (all businesses) already covers the tenant again, as long as
  central exclusion (step 5 above) is implemented as "exclude only
  tenants with a FRESH heartbeat", not "exclude all migrated tenants
  forever". This is the recommended form of exclusion.

Path A is the Phase 2 pilot: deploy to HQ, verify no duplicates, no
drops, correct unsubscribe headers, correct Resend id stamping, then
roll out tier by tier.

### Path B (later): full in-container send loop

Port the orchestration + dependencies from the inventory table into
the worker container (vendored modules under `vps/email-campaign-worker/`,
or a shared package both the app and the worker import). The worker
then talks to Supabase and Resend directly and never touches Vercel
for sends.

- **True compute offload**: central load no longer grows with tenant
  count; the scaling property the VPS move promises.
- **Cost**: the extraction itself, plus a second implementation to
  keep in lockstep with central changes (audience filter, branded
  HTML, tracking). Mitigation: extract, don't duplicate — move the
  pure modules (filter, branded HTML, tier gating) into a shared
  location both sides import, and keep the DB-backed modules as thin
  Supabase wrappers with identical query shapes. Every shared-module
  change then needs the central test suite AND the worker tests to
  pass before merge.
- **Trigger**: do Path B when Vercel function time or central-route
  contention becomes the bottleneck, or when a tenant's campaign
  volume outgrows the 150s central budget. Not before Path A proves
  the scoping, fallback, and pacing in production.

## Rate limiting (the new risk the VPS move introduces)

Three limits interact; the worker must respect all three:

1. **Per-campaign per-pass batch (preserved):** 50 sends per campaign
   per pass, ~60s poll interval. A tenant's send pace is unchanged by
   the move; it just no longer competes for pass slots.
2. **Resend account rate limits (new risk, addressed by this PR's
   foundation module):** with the shared platform key, N workers
   sending at once burst past Resend's account-level limit where the
   central sweep never did. Rules (Path B implementer note: the
   timing/classification half lives in `lib/resend-backoff.mjs`; the
   re-queue half below is the drain loop's job, because that module
   is pure and touches no rows):
   - On a 429, PAUSE the whole drain pass. Never mark recipients
     failed on a rate limit (a failed mark ends their retry life).
     But "retry the batch next pass" is NOT automatic, and the old
     wording of this rule was wrong: the drain query
     (`listPendingRecipients`, `status = 'pending'`) will never
     re-list rows whose claims already moved to `sent`, so a bare
     pause would strand already-claimed-but-unsent recipients as
     "delivered" forever. Before pausing, the pass MUST explicitly
     re-queue every claimed-but-unsent recipient in the batch with a
     status-guarded release (`sent -> pending`, conditional on
     `status = 'sent'` AND no Resend message id stamped on the row),
     so the next pass's drain query returns them. The only
     alternative is to change the drain query itself to include
     claimed-but-unsent rows for the current pass (same guard: no
     Resend id stamped); either way, re-queueing must be an explicit
     step, not something the next pass does on its own.
   - Release before pausing, as a single guarded batch update, and
     do not enter the pause until that update commits. Crash
     handling: a crash between the release and the pause is accepted
     under the deliberate at-most-once bias, not recovered — any row
     whose release did not commit stays claimed-but-unsent and is
     never retried, exactly like a crash mid-send today. The single
     batch update bounds that loss to the current batch (at most 50
     recipients per campaign), and a failed release must be logged
     loudly, never treated as a clean pause.
   - Prefer the server's `Retry-After` header when present and sane;
     else exponential backoff with full jitter
     (`min(max, base * 2^attempt) * random()`), so N workers do not
     retry in lockstep. Cap attempts per pass (default 5); an
     exhausted pass releases its claimed-but-unsent rows exactly as
     above and retries on the next poll interval, never in a
     tight loop.
   - Classify every send error first: `rate_limited` (429) and
     `transient` (5xx / network) pause and re-queue as above, then
     retry; `permanent` (other 4xx) follows the central downgrade
     path; `unknown` fails open toward retry, never toward silently
     dropping a send.
   - If 429s become routine at scale, the lever is per-business
     Resend keys (future hardening), which also splits the
     rate-limit budget and the reputation per tenant.
3. **Per-business daily caps (gap, follow-up):** no daily cap exists
   in the central code today (pacing is only the 50-per-pass batch).
   The VPS worker does not invent one here, but a daily cap is the
   natural next lever once sends are per-tenant: a
   `email_campaign_daily_sends` counter (business_id, date, count)
   checked before each batch, configurable per tier.

## Testing strategy

- **Unit (this PR):** `lib/resend-backoff.mjs` is pure and tested with
  `node:test`, no deps. Run from the repo root:
  `node --test vps/email-campaign-worker/lib/resend-backoff.test.mjs`
  (9 tests: Retry-After parsing incl. garbage/negative rejection,
  backoff ceiling + jitter, 429 recognition across SDK error shapes,
  error classification, retry gating, attempt exhaustion).
- **Path A pilot:** HQ tenant, central exclusion by fresh heartbeat
  only. Audit: zero duplicate recipient sends (claim atomicity),
  zero drops (pending rows drain to completion), unsubscribe headers
  present on every mail, Resend ids stamped, counters converge.
- **Path B (when built):** contract tests asserting the worker's send
  loop produces identical recipient outcomes to central for a scripted
  campaign (promotion, snapshot counts incl. tag/closed rules,
  suppression re-check, failure downgrade, completion counters).
  Shared-module changes require central + worker tests green.
- **Load:** simulate N workers against the Resend sandbox key and
  confirm 429s produce pauses, not failures, and no recipient is
  marked failed by a rate limit; also confirm claimed-but-unsent
  rows are released back to `pending` and drain on the next pass
  (no recipient stranded in `sent` with no Resend id).

## Phased plan

1. **This PR:** design + `lib/resend-backoff.mjs` with tests. No
   central behavior change, no mail sent.
2. **Business filter** (sibling PR) + **heartbeat/fallback** (sibling
   PR) land.
3. **Path A pilot:** thin worker posts scoped kicks to the central
   route; HQ only; exclusion by fresh heartbeat. Verify the audit
   list above.
4. **Path A rollout:** tier by tier (Enterprise -> Standard ->
   Starter), watching Resend 429 rates as the migrated count grows.
5. **Path B decision point:** if Vercel time or the 150s budget binds,
   extract shared modules and port the drain loop in-container,
   starting with the pure modules (filter, branded HTML, tier gating),
   then the DB-backed ones (links, opens, mailbox), then the
   orchestration. Each step ships with contract tests.
6. **Retirement:** after 2 weeks stable on the final path, the central
   sweep becomes fallback-only (stale-heartbeat tenants) for migrated
   tenants.

## What is NOT in this PR

- The send-loop port (Path A pilot code / Path B extraction).
- The heartbeat table and central fallback sweeper.
- Central-sweep exclusion for migrated tenants.
- Per-business Resend keys and per-business daily caps.
- Deploy-script integration (`vps/scripts/deploy-client.sh`).
- The worker `package.json` test script: intentionally untouched so
  this PR merges cleanly whether it lands before or after the
  scoping PR. Once the scoping PR merges, add
  `"test": "node --test lib/*.test.mjs"` to
  `vps/email-campaign-worker/package.json` (one line).
- README link: `vps/email-campaign-worker/README.md` ships in the
  scoping PR (not on `main` yet), so this PR does not edit it. Once
  that README merges, add a one-line link to this plan under its
  "What is NOT in this PR" section.
