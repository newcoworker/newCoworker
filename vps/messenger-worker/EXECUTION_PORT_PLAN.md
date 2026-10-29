# Messenger VPS worker: execution port plan

Follow-up to the Messenger VPS worker scoping PR. That PR scaffolds
`vps/messenger-worker/` (polling loop only, no execution logic). This
document designs the execution port: what the central worker does today,
what moves to the VPS, what stays central, and the phased plan to get
there without double-sends or dropped replies.

Status: DESIGN + FOUNDATION ONLY. This PR changes no central behavior,
adds no migration, and deploys nothing. The foundation code in `lib/`
is pure, dependency-free Node.js, covered by `node --test` tests.

## 1. What the central worker does today

Pipeline (all paths relative to the repo root):

1. **Ingest (stays central).** Meta/WhatsApp webhooks land on the
   platform's single verified webhook endpoint. `src/lib/meta/webhook.ts`
   stores the inbound message, then `insertMessengerJob` writes one row
   to `messenger_jobs` (`business_id`, `conversation_id`,
   `user_message_id`) and kicks the central worker fire-and-forget.
   The dm-auto-reply-off check happens here too: no job is enqueued at
   all when the owner turned auto-reply off, so the engine never runs.
2. **Retry net (stays central for unmigrated tenants).** pg_cron hits
   Edge `messenger-jobs-sweep` every minute, which forwards to
   `POST /api/internal/messenger-worker` (route:
   `src/app/api/internal/messenger-worker/route.ts`, `maxDuration` 300s,
   Node runtime). This is the retry net for anything the inline kick
   missed, plus stale-claim reclaims.
3. **Worker loop (`src/lib/messenger/worker.ts`,
   `processMessengerJobs`, batch limit 8).** Per invocation:
   - Reclaim wedged claims first (`messenger_jobs_reclaim_stale`,
     claims stuck > 10 minutes go back to `queued`).
   - Loop up to 8 times: claim one job, process it, never throw
     per-job. Summary counts: `requeued`, `claimed`, `replied`,
     `failed`.
4. **Claim (`claimMessengerJob` in `src/lib/messenger/db.ts`, RPC
   `claim_messenger_job(p_worker_id text)` in
   `supabase/migrations/20260808010000_messenger_channel.sql`).**
   Atomic, `FOR UPDATE ... SKIP LOCKED`, one job per call, oldest
   first, any tenant (this is the shared-queue contention this whole
   VPS effort eliminates). Guards:
   - `status = 'queued'`, `attempts < 3`.
   - No `processing` job on the same conversation (a conversation never
     gets two simultaneous turns, or the lead gets two AI replies).
   - The conversation row itself is locked, so two claims racing before
     either commit serialize; the loser skips the candidate.
   - On claim: `status = 'processing'`, `claimed_by`, `claimed_at`,
     `attempts + 1`, `started_at` coalesced.
   - service_role only.
5. **Per-job gates, in exact order** (worker.ts). A failure at any gate
   is terminal (fail, no retry) unless noted:
   - Conversation exists, else `conversation_missing`.
   - 24-hour standard messaging window open
     (`messengerWindowOpen`: `now - last_user_message_at <= 24h`; see
     `lib/window-gate.mjs`, ported exactly in this PR), else
     `window_expired`. Beyond the window, nudges ride SMS once a phone
     is captured; the worker never sends outside the window.
   - Send account resolves (Meta page token from `meta_connections`,
     WhatsApp Cloud API token from `whatsapp_connections`), else
     `not_connected`.
   - DM auto-reply still on (`metaDmAutoReplyEnabled`), else
     `dm_auto_reply_off` (quiet: the engine must not run, or it would
     send the over-cap "temporarily unavailable" line).
   - Best-effort display-name backfill on first touch (Meta/Instagram
     only; WhatsApp names arrive with the webhook).
   - History load; `historyMaxMessageId` = max message id seen, used
     by the commit to supersede covered siblings.
   - Tier gate: Standard+ only for automatic Gemini replies
     (`messengerAllowedForTier`), else `tier_blocked`. Inbox ingest
     and owner manual send stay on Starter; the fail is terminal so
     reclaim does not loop.
   - Staff turn first (`runMessengerStaffTurn`): owner/roster senders
     get the owner coworker, never the customer sales assistant.
     `silent` -> `staff_mode_off` (terminal, quiet, no fall-through to
     the customer engine). `failed` + terminal -> fail with its code.
     `failed` + non-terminal -> thrown, owned by the retry ladder.
   - Gemini turn (`runMessengerGeminiTurn`, engine in
     `src/lib/messenger/engine.ts`): grounding over the business
     vault, the restricted customer-facing tool surface (knowledge
     lookup, lead capture, calendar find/book, document share), the
     shared AI spend fuse checked BEFORE calling Google, billed tokens
     metered under surface `messenger_gemini_engine`.
   - Send via Messenger Send API or WhatsApp Cloud API with the
     resolved token.
   - Commit atomically (`messenger_job_complete` RPC): assistant
     message + job done + supersede older queued siblings the reply
     covered, one transaction.
6. **Failure ladder (worker.ts).** The ordering rules that prevent
   double-sends and misleading dead-letters:
   - Send-before-commit: a failed commit AFTER a successful send is
     logged loudly and the job is failed (`commit_failed_after_send`),
     never left `processing` (stale reclaim would requeue it and the
     retry would send a duplicate reply). The complete RPC's
     idempotent replay plus superseded-sibling logic keep a retried
     turn from double-writing the transcript.
   - Terminal codes (no retry): `conversation_missing`,
     `window_expired`, `not_connected`, `dm_auto_reply_off`,
     `tier_blocked`, `staff_mode_off`, `meta_token_expired`,
     `no_input`, `no_api_key`. `no_input` (nothing to answer, e.g. the
     owner's manual reply is the newest turn) and `no_api_key`
     (platform misconfigured) must not burn retries.
   - Dead Meta token is terminal for EVERY job in the outage
     (`isMetaTokenDead`), reported via `reportMetaCallFailure`
     (surface `messenger_send`). WhatsApp is excluded on purpose: a
     WhatsApp 190 is the WhatsApp credential, and flagging
     `meta_connections` for it would tell the owner their Facebook
     connection died when it had not.
   - Transient failure (Gemini blip, Send API 5xx): requeue while
     `attempts < 3`; the final attempt's failure sticks as
     `turn_failed`.
   - Every fail/requeue is guarded to THIS claim generation
     (`claimed_at` token): a slow loser can never stamp `error` over
     a turn a reclaimer committed, and requeue only flips jobs still
     `processing` under the same `claimed_at`.

## 2. Webhook flow under VPS workers

Webhooks do NOT move to the VPS. Meta requires a single verified
endpoint, and exposing every tenant VPS to the public internet for
webhooks is a non-goal. What changes:

- Ingest stays exactly as today: central webhook stores the message,
  enqueues the job, acks Meta 200. No change to `webhook.ts`.
- The fire-and-forget kick to the central worker becomes unnecessary
  for migrated tenants: the VPS worker polls its own business's queue
  on a short interval (recommended 5s; the Gemini turn already budgets
  30s, so 5s of poll latency is negligible for reply latency, and it
  keeps the worker simple with no inbound port).
- The central per-minute sweep stays as the retry net for unmigrated
  tenants AND as the fallback for migrated tenants whose VPS worker
  has gone stale (see the heartbeat + fallback sweeper follow-up).
  Fallback claiming must exclude healthy migrated tenants, or the
  central worker and the VPS worker race the same job. The claim RPC's
  conversation lock prevents a true double-send, but the loser burns a
  turn; exclusion is still required (see section 5, Phase 3).

## 3. Port strategy: recommended approach

Three options were evaluated. The recommendation is (c).

### (a) Full Node.js port of worker + engine — rejected for Phase 1

The engine (`src/lib/messenger/engine.ts`) imports roughly twenty
platform modules: vault sync, agent tool settings, documents, the
billing AI-spend meter, webchat engine tools, Messenger lead capture,
contact booking context, calendar tools, i18n, Gemini chat clients.
Porting all of it to a standalone worker duplicates the most
drift-sensitive logic in the platform: prompts, tool surfaces, the
spend fuse, and lead attribution. A drifted worker could overspend a
business, pitch with stale instructions, or misattribute leads, and
the divergence would only surface in production. This is a valid
long-term direction (it removes the central turn dependency entirely)
but it is the wrong first step.

### (b) Shared module extracted for both runtimes — rejected for Phase 1

Extracting the engine and worker into a package importable by both
Next.js and the VPS worker is cleaner than a fork, but the engine is
deeply coupled to Next.js server constructs (service Supabase client,
vault reads, document store) today. The extraction itself is a large
refactor with its own regression risk, and it pays off only once the
VPS worker is already proven. Revisit if the central turn API (option
c) becomes a bottleneck.

### (c) Thin VPS orchestrator + central turn API — RECOMMENDED

The VPS worker owns everything cheap, local, and queue-shaped; the
platform owns everything model-, billing-, and credential-shaped:

| Step | Where | Why |
| --- | --- | --- |
| Poll + claim (business-filtered) | VPS | Eliminates shared-queue contention, the actual bug |
| Reclaim wedged claims | VPS (its own business only) | Same RPC, scoped |
| Conversation + history load | VPS (direct DB read, service key) | Plain reads, no secrets |
| 24h window gate | VPS (ported pure function, this PR) | Zero deps, exact semantics |
| Tier gate | VPS (direct `businesses.tier` read) | Plain read |
| DM auto-reply gate | Central turn API | Lives with the engine; single source |
| Staff turn + Gemini turn | Central turn API | Prompts, tools, spend fuse stay single-sourced |
| Send via Send API | VPS | Thin HTTPS call; token from turn response (below) |
| Atomic commit | VPS (existing RPC) | Already atomic; no change |
| Terminal vs transient classification | Split (see below) | Token-health stays central |

New central endpoint (follow-up PR): `POST /api/internal/messenger-turn`,
service-key authenticated, body `{ businessId, conversationId,
history }`, returns `{ reply, sendAccount: { token,
dmAutoReplyEnabled } }` or a terminal code (`staff_mode_off`,
`no_input`, `no_api_key`, over-cap refusal). The turn API re-checks
the dm-auto-reply gate and runs the staff turn then the Gemini turn,
exactly as the worker does today. The token rides the turn response
so the VPS worker makes no second round trip; it is used for the
immediate Send API call only and is never logged or persisted by the
worker. The VPS is a trusted tenant environment (same trust model as
chat-worker, which already holds the service key), so this is no wider
than existing VPS access.

Failure classification under (c):

- Turn API terminal codes -> VPS fails the job with that code, no
  retry (same as today).
- Turn API transient 5xx / timeout -> VPS requeues while
  `attempts < 3`, else `turn_failed` (same ladder).
- Send API failure on the VPS: Meta token-dead (190) -> VPS calls a
  central `reportMetaCallFailure` endpoint (token-health stays
  central, including the WhatsApp exclusion) and fails the job
  `meta_token_expired`. Send 5xx -> requeue ladder.
- Commit failure after a successful send -> fail
  `commit_failed_after_send`, never leave `processing` (the
  send-before-commit rule is unchanged and is the single most
  important invariant in this port).

What (c) buys now: the queue contention is gone on day one of the
pilot, because claims are business-scoped. What it deliberately does
not buy yet: central Gemini compute still happens per job. That is
fine — per-job compute is not a queue, it cannot starve another
tenant's claims, and it keeps prompts, tools, spend metering, and
lead capture single-sourced while the VPS rollout proves itself.

## 4. Foundation code in this PR (`lib/`)

Dependency-free Node.js modules (no imports beyond Node builtins), so
they run in the VPS worker container and in `node --test` with no
install step. They take their Supabase client as a parameter instead
of importing one, so tests inject a fake and production injects a
`@supabase/supabase-js` client.

- `lib/window-gate.mjs` — exact port of `messengerWindowOpen` and
  `MESSENGER_WINDOW_MS` from `src/lib/messenger/db.ts`. Pure:
  `now - last_user_message_at <= 24h`, unparseable dates closed,
  future timestamps open (clock-skew behavior preserved, not
  "fixed"). This is the POC: the simplest gate in the pipeline, and
  the one whose semantics must not drift, because a wrong window
  decision either spams outside Meta's 24h policy or drops a live
  conversation.
- `lib/job-lifecycle.mjs` — thin wrappers over the exact Supabase
  calls the central worker makes: `claimMessengerJob` (RPC
  `claim_messenger_job`, with an optional `businessId` that is passed
  as `p_business_id` once the follow-up migration lands),
  `completeMessengerJob` (RPC `messenger_job_complete`, numeric
  message-id validation), `failMessengerJob` and
  `requeueMessengerJob` (guarded updates: `claimed_at` generation
  token, code truncated to 100 chars, detail to 500, same as central),
  `reclaimStaleMessengerJobs` (RPC `messenger_jobs_reclaim_stale`,
  non-numeric count coerced to 0).
- Tests: `lib/window-gate.test.mjs` (boundary at exactly 24h open,
  24h+1ms closed, invalid/missing dates closed, future open) and
  `lib/job-lifecycle.test.mjs` (fake Supabase client recording RPC
  params and update chains; truncation, guards, and error paths).
  Run: `node --test lib/*.test.mjs`.

## 5. Phased plan

- **Phase 0 (this PR):** plan + foundation (`window-gate`,
  `job-lifecycle`, tests). No central change, no migration, no
  deployment.
- **Phase 1 (follow-up PR):** migration adding `p_business_id uuid
  default null` to `claim_messenger_job`. When set, the claim adds
  `and j.business_id = p_business_id`; when null, today's behavior
  (any tenant) for the central worker and fallback. Same guards,
  same per-conversation lock, same service_role grant, pinned
  `search_path`. Validate against local PostgreSQL with two tenants
  interleaved: filtered claims return only the requested tenant.
- **Phase 2 (follow-up PR):** central turn API
  (`POST /api/internal/messenger-turn`) + token-failure report
  endpoint, both service-key authenticated. Contract tests: the API's
  terminal codes and reply shape match what the VPS worker expects;
  the existing central worker's behavior is untouched (it keeps
  calling the engine directly).
- **Phase 3 (follow-up PR):** full VPS worker loop in
  `vps/messenger-worker/worker.mjs` (from the scoping PR's skeleton):
  poll 5s, claim batch, gates in section 1 order, turn API call,
  send, commit, failure ladder, heartbeat every 60s. Central claim
  exclusion for migrated tenants (so the per-minute sweep does not
  race the VPS worker), plus the fallback sweeper that resumes
  central claiming for tenants with stale heartbeats (> 5 min).
- **Phase 4 (pilot):** one opt-in tenant (HQ). Success criteria before
  wider rollout: zero duplicate sends (tracked via the commit RPC's
  supersede logic + send logs), zero dropped jobs vs the central
  baseline over one week, p95 reply latency within 10s of the central
  baseline (poll interval is the only added latency), error-code
  distribution matches central (no new `turn_failed` spike).
- **Phase 5 (rollout):** tier by tier (Enterprise, Standard, then
  Starter where eligible — note the tier gate already restricts
  Gemini replies to Standard+, so Starter VPS workers would handle
  ingest-adjacent work only). Retire central claiming for migrated
  tenants; keep the central worker as the fallback path only.
- **Later, optional:** full engine port (option a) or shared module
  (option b) if the central turn API becomes a bottleneck or a
  cost center. Not required for the queue-contention fix.

## 6. README addition (apply when the scoping PR merges)

The scoping PR owns `vps/messenger-worker/README.md`. Add this
section to it (included here so the merger applies it in one step
instead of re-deriving it):

```markdown
## Execution port

See [EXECUTION_PORT_PLAN.md](EXECUTION_PORT_PLAN.md) for the full
design: what the central worker does today, the recommended thin
orchestrator + central turn API approach, and the phased rollout.

Foundation code in `lib/` (dependency-free, `node --test lib/*.test.mjs`):

- `window-gate.mjs` — exact port of the 24h messaging-window gate.
- `job-lifecycle.mjs` — claim/complete/fail/requeue/reclaim wrappers
  over the existing Supabase RPCs and guarded updates.
```

## 7. Open items (follow-up PRs)

1. `p_business_id` migration for `claim_messenger_job` (Phase 1).
2. Central turn API + token-failure report endpoint (Phase 2).
3. Full VPS worker loop, heartbeat, fallback sweeper, central claim
   exclusion for migrated tenants (Phase 3).
4. Deploy script integration (`vps/scripts/deploy-client.sh`) so new
   tenants get the worker automatically (owned by the scoping track).
5. Pilot metrics dashboard or log query (duplicate sends, drops,
   latency vs central baseline) before Phase 5 rollout.
