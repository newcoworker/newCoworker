# Coworker VPS worker: execution port plan

Design + foundation for porting reply execution from the central worker to
the per-tenant VPS worker. This is the execution follow-up to the
coworker-worker scoping PR (branch `cursor/vps-coworker-worker`, scaffolding
+ design only). This PR adds only new files under `vps/coworker-worker/` so
it merges cleanly after the scoping PR; it does not modify the scoping
PR's README, Dockerfile, or worker skeleton. On merge, the scoping README
should link this document under "What remains (follow-up PRs) item 2".

## 1. What the central worker does today

Call chain (all verified against the repo at `origin/main`):

```
Channel webhook → insertCoworkerUserMessage (conversation + message + job)
  → kickCoworkerWorker (fire-and-forget POST /api/internal/coworker-worker)
  → pg_cron per-minute → coworker-jobs-sweep Edge Function → same route
  → processCoworkerJobs (src/lib/coworker-channels/worker.ts, 123 lines)
```

### 1a. The shared loop (`worker.ts`, 123 lines)

`processCoworkerJobs` owns everything channel-independent:

1. **Reclaim (best effort).** `reclaimStaleCoworkerJobs()` requeues
   `processing` jobs whose claim went stale (>10 min); max-attempts rows
   flip to `error`. A reclaim failure only logs a warning; it never blocks
   draining the queue.
2. **Bounded batch.** At most `MAX_JOBS_PER_RUN = 8` jobs per pass.
3. **Claim.** `claimCoworkerJob(workerId)` → RPC `claim_coworker_job`
   (see 1b). A claim failure breaks the pass (jobs are not failed).
4. **Dispatch.** `coworkerAdapterFor(job.channel)`; an unknown channel
   fails the job TERMINALLY (`unknown_channel`), because retrying cannot
   conjure an adapter and the job would block its whole conversation.
5. **Run.** `adapter.runJob(job)` returns `true` when the speaker got an
   answer, `false` otherwise. `false` is batch accounting, not an error:
   a job that terminates honestly without a reply (surface switched off,
   tenant over cap and told so) is a normal outcome.
6. **Crash.** A throw from `runJob` becomes a RETRYABLE failure
   (`worker_crash`), so the job requeues until the attempts ceiling.

Result shape: `{ reclaimed, processed, failed }`.

### 1b. The store (`src/lib/db/coworker-chat.ts`, 350 lines)

All SQL primitives are service-role only (RLS on, no policies):

| Function | Mechanism | Semantics that must be preserved |
|---|---|---|
| `claimCoworkerJob` | RPC `claim_coworker_job(p_worker_id)` | Global oldest-first, `attempts < 3`, per-conversation serialization (refuses to claim while a sibling in the same conversation is `processing`), `FOR UPDATE SKIP LOCKED`, limit 1, sets `processing` + `claimed_by` + `claimed_at` + `attempts+1` + `started_at`. Returns 0 or 1 row. |
| `completeCoworkerJob` | RPC `coworker_job_complete` | Inserts the assistant message, bumps the conversation, marks the job `done`, supersedes covered queued siblings. |
| `failCoworkerJob` | Direct `coworker_jobs` update | Terminal → `error` + `completed_at`; retryable → `queued` with claim cleared. |
| `reclaimStaleCoworkerJobs` | RPC `coworker_jobs_reclaim_stale` | `processing` + `claimed_at` > 10 min old → `queued` (or `error` at max attempts). Returns affected count. |
| `getCoworkerConversationById`, `listCoworkerMessages` | Direct selects | History window, oldest first, bounded (adapters use 12). |
| `insertCoworkerUserMessage` | Direct inserts | Dedupes redeliveries via unique violation (23505) → returns null (ack-and-move-on, never a double answer). |
| `getOrCreateCoworkerConversation`, `updateCoworkerConversationIdentity`, `markCoworkerHelloSent` | Direct selects/inserts/updates | Webhook-side helpers; stay central (webhooks land centrally). |

The claim RPC needs a follow-up migration adding `p_business_id`
(scoping README, item 1). The VPS worker passes its own `BUSINESS_ID`;
the central worker passes null during migration. Until that migration
lands, the VPS worker cannot claim (PostgREST rejects unknown RPC args),
so the claim filter is a hard prerequisite for Phase 2b, not an
optional extra.

### 1c. The adapters (`src/lib/coworker-channels/registry.ts`)

Four adapters, one `runJob(job)` each. The adapter owns posting the
answer and closing the job out, because only it knows how its provider
says things.

| Channel | File | Lines | Distinct behavior |
|---|---|---|---|
| slack | `src/lib/slack/worker.ts` | 384 | Streaming (`chat.startStream`/`appendStream`/`stopStream`), "is thinking" status indicator (explicitly cleared on DM replies), workspace-profile identity branch (verified owner email → full dashboard persona + owner-power tools; everyone else → team persona, tools hard-off), EMAIL_SEND block streaming-withhold (`<<` marker). |
| telegram | `src/lib/telegram/adapter.ts` | 241 | Shared-contact-card identity (`findChannelIdentity`), plain `telegramSendMessage`, HTML escaping. No streaming. |
| teams | `src/lib/teams/adapter.ts` | 210 | Entra object-id identity, `teamsSendActivity`. |
| google_chat | `src/lib/google-chat/adapter.ts` | 208 | Workspace-address identity, `googleChatSendMessage`. |

Every adapter shares this skeleton (verified in all four files):

1. Load conversation (`getCoworkerConversationById`); missing →
   terminal `conversation_missing`.
2. Load active connection (`getActiveSlackConnection` /
   `getActiveCoworkerConnection`); missing → terminal `no_connection`
   (uninstalled mid-queue: nothing to post with, nothing to retry into).
3. Tier gate (`coworkerChannelAllowedForBusiness`): Standard and up
   only (`src/lib/coworker-channels/tier-gate.ts`). A Starter tenant, or
   a tenant that downgrades after connecting, keeps its stored connection
   row while the surface stops acting; nothing is deleted, so an upgrade
   resumes without a reconnect.
4. Load history (12 messages), find the latest user message; none →
   terminal `no_user_message`.
5. Resolve speaker + locale, run the turn (see 1d), post the answer,
   complete or fail the job. Terminal fails return `false`, never throw.

### 1d. The turn (the heavy part)

All four adapters call the same turn:

```
runOwnerSurfaceTurn (src/lib/owner-surfaces/run-turn.ts, 322 lines)
  → runInlineChatTurn (src/lib/dashboard-chat/inline-turn.ts, 1139 lines)
    → Gemini inline engine (GOOGLE_API_KEY ?? GEMINI_API_KEY, platform key,
      not per-business)
    → owner-surface system prompt, gates, tools, speaker, turn surfaces
  → fulfillOwnerEmailBlocks (src/lib/dashboard-chat/email-blocks.ts)
  → scheduleCaptureOwnerRuleInline (src/lib/dashboard-chat/schedule-memory-capture.ts)
  → resolveOwnerUiLocaleForEmail (src/lib/i18n/owner-locale.ts)
```

The turn stack is ~1,500+ lines before counting its own dependencies
(context, system, gates, staff-mode, speaker, turn-surfaces, email
blocks, memory capture, i18n). It is written with Next.js `@/` imports,
the Next.js Supabase server client, and the repo logger. It is the bulk
of any port, and it is also the part where a behavior drift would be
user-visible (different prompts, gates, or tools → different replies).

### 1e. Secrets the execution path needs

- **Provider credentials are encrypted at rest.**
  `bot_token_encrypted` / `credentials_encrypted` are decrypted with
  `decryptIntegrationSecret` (`src/lib/integrations/secrets.ts`), whose
  key is `INTEGRATIONS_ENCRYPTION_KEY ?? SUPABASE_SERVICE_ROLE_KEY`.
  Consequence: a VPS worker holding the service role key can already
  decrypt credentials UNLESS central sets a distinct
  `INTEGRATIONS_ENCRYPTION_KEY`, in which case that key must also be
  written to the VPS `.env` at provision time.
- **Gemini key is a platform key** (`GOOGLE_API_KEY ?? GEMINI_API_KEY`),
  not per-business. Any VPS-side turn needs it in the VPS `.env`; a
  central turn API needs no new secret.
- **Service role key** is already on the VPS per the scoping design
  (bypasses RLS, same trust model as chat-worker and aiflow-worker).

## 2. Port strategy: recommendation

Three options were considered. The foundation in this PR (the shared
loop + store client) is common to all three; only the turn placement
differs.

### Option A: Full Node.js port of the turn stack (not recommended first)

Port `run-turn.ts`, `inline-turn.ts`, and their dependencies to
`vps/coworker-worker/` as plain Node modules. Two copies of prompts,
gates, and tools, drifting apart on every central change. ~2,000+ lines
plus provider clients, and every central turn change would need a
mirrored VPS change to keep replies identical. This is the highest
behavior risk for a real-time, customer-facing path.

### Option B: Shared execution module (not recommended first)

Refactor the central turn stack into runtime-neutral TypeScript
importable by both Next.js and the VPS worker. Correct long-term, but
it refactors production paths (aliases, server client, logger, Gemini
SDK wiring) to serve a migration, and the refactor itself is a
behavior-risk event for every channel at once.

### Option C (recommended): VPS owns queue + send, central owns the turn

- The VPS worker runs the shared loop (this PR's foundation), claims
  only its own `BUSINESS_ID`, resolves conversation/connection/tier/
  history, and posts the answer with the provider client.
- The turn itself runs behind a NEW internal API route centrally
  (e.g. `POST /api/internal/coworker-turn`, bearer-authed like
  `/api/internal/coworker-worker`), which runs `runOwnerSurfaceTurn`
  unchanged and returns the reply text plus email-block fulfilments.
- The VPS adapter calls the turn route, then sends via the provider API
  and completes the job with the existing RPC.

Why this is the right Phase 2:

- **It solves the actual incident class.** The Oct 28 incident was
  shared-QUEUE starvation, not turn-compute contention. Queue draining,
  claiming, and per-conversation serialization move to the VPS; the
  turn route is stateless and scales horizontally on Vercel, unlike the
  shared queue. One tenant's flood can no longer delay another tenant's
  claims.
- **One copy of the hard logic.** Prompts, gates, tools, and the Gemini
  engine stay in exactly one place. No reply-behavior drift between
  central and VPS tenants during migration.
- **No new secrets on the VPS for the turn.** The Gemini platform key
  stays central. The VPS needs only what the scoping design already
  gives it (service key, business id) plus `INTEGRATIONS_ENCRYPTION_KEY`
  if central sets one distinct from the service key.
- **Failure mode matches today's crash path.** If the turn route is
  down or times out, the adapter throws → retryable `worker_crash` →
  job requeues under the attempts ceiling → reclaim picks it up. A
  turn outage degrades to delayed replies, never lost jobs or double
  answers (completion stays atomic via `coworker_job_complete`, and
  provider sends happen only after a successful turn).
- **Honest limitation.** This keeps a central hop per reply. If turn
  latency or central load ever becomes the bottleneck, Option A or B
  becomes Phase 5 (full local turn). Nothing in this design blocks that:
  the loop, store, and adapter seam are identical; only the turn call
  changes from HTTP to local.

Rejected alternative: running the turn through the VPS-local llm-router
(Rowboat). The coworker turn is not Rowboat; it is the Gemini inline
engine with owner-surface tools. Routing it through a different engine
would change reply behavior, which needs its own parity study before
anyone proposes it as a port path.

## 3. Phased plan

### Phase 2a (prerequisites, separate follow-up PRs)

- Claim filter migration: `claim_coworker_job(p_worker_id,
  p_business_id)` (scoping README item 1). Hard prerequisite.
- Heartbeat table + central fallback sweeper (scoping README item 3):
  30s heartbeats, 2-min staleness threshold (tighter than AiFlow's
  5-min because chat is real-time), central worker temporarily claims
  stale tenants' jobs until heartbeats resume.
- Central claim exclusion for migrated tenants (scoping README item 5):
  the central worker must skip tenants with active VPS workers, or the
  webhook kick + per-minute sweep would claim VPS tenants' jobs before
  the VPS poll, defeating isolation.

### Phase 2b (this PR's follow-through: turn route + first adapter)

1. Add `POST /api/internal/coworker-turn` centrally: bearer-authed,
   takes `{ businessId, channel, conversationId, history, speaker,
   locale }`, runs `runOwnerSurfaceTurn`, returns `{ text,
   emailBlocks }`. Budget ~60s per turn (the route comment on
   `/api/internal/coworker-worker` budgets 60s of inline engine plus
   provider posts per turn; a batch of 8 needs the 300s ceiling, but a
   VPS adapter calls per job, so 60s + send time is the per-call
   budget).
2. Port the first adapter, simplest first: **Telegram** (no streaming,
   no Slack identity branch, plain send). Then Teams, then Google
   Chat, then **Slack last** (streaming + identity branch + EMAIL_SEND
   streaming-withhold is the most complex adapter; it proves the most
   but risks the most if ported first).
3. Each adapter port = its skeleton from 1c (conversation, connection,
   tier gate, history, latest-user check) + turn-route call + provider
   send + complete/fail. Provider send clients (`telegram/client.ts`,
   `teams/client.ts`, etc.) are small HTTP wrappers and port directly.
4. Deploy the VPS worker to ONE opt-in tenant (HQ) with the central
   worker excluding that tenant. Verify: replies send correctly,
   per-conversation order holds, no duplicates, no drops, p95 reply
   latency at or below the central path (2s poll floor vs the central
   inline kick; expect VPS p95 within ~2s of central).

### Phase 3: Tier rollout

Enterprise → Standard → Starter, watching heartbeat staleness, central
fallback activations, and per-tenant reply latency. Starter tenants are
gated out of coworker channels by the tier gate anyway (Standard+), so
Starter rollout is about worker presence, not new reply traffic.

### Phase 4: Central path retires to fallback-only

Once all tenants are on VPS workers and stable for 2 weeks, the central
worker's job-claiming path is disabled; the per-minute cron sweep
becomes the fallback sweeper, not the primary drain.

### Phase 5 (optional, only if needed): full local turn

If the central turn route ever becomes a latency or load bottleneck,
revisit Option A or B. Trigger metric: turn-route p95 or error rate
degrading VPS-tenant reply latency vs central-tenant latency. Not
planned work until that trigger fires.

## 4. Testing strategy

1. **Unit (this PR).** `execution/loop.test.mjs` and
   `execution/store.test.mjs` run on plain `node --test execution/loop.test.mjs execution/store.test.mjs` with injected
   fakes (no Supabase, no network). They pin the loop contract:
   reclaim best-effort, 8-job cap, claim failure breaks the pass,
   unknown channel → terminal fail, adapter `true`/`false` accounting,
   throw → retryable fail, and the exact RPC/update shapes the store
   client sends.
2. **Adapter parity (Phase 2b, per adapter).** Same fixture conversation
   + history through the central adapter and the VPS adapter; diff the
   provider send payload and the completion call. Any diff blocks that
   adapter's rollout. Fixtures must cover: normal reply, terminal fails
   (missing conversation, no connection, no user message, tier-blocked),
   and the EMAIL_SEND path (Slack).
3. **Shadow mode (Phase 2b, staging).** On a staging VPS, run the VPS
   worker against a staging tenant with the turn route in dry-run:
   claim, run, compare the turn output to the central worker's output
   for the same job, but do NOT send or complete. This catches turn
   drift before any customer sees a VPS reply.
4. **Kill test (Phase 2b, staging).** Kill the VPS worker mid-queue;
   verify the central fallback picks up queued jobs within the 2-min
   staleness threshold and no job is lost or double-answered.
5. **Flood test (Phase 3 gate).** Flood one staging tenant's queue;
   verify another tenant's p95 reply latency is unaffected. This is the
   test the Oct 28 incident motivates; it gates tier rollout.

## 5. What this PR contains (foundation)

- `execution/loop.mjs` — dependency-injected port of
  `processCoworkerJobs`: reclaim (best effort), bounded batch of 8,
  claim → adapter lookup → run, unknown channel → terminal fail,
  throw → retryable fail. Same result shape
  `{ reclaimed, processed, failed }`. Takes `businessId` and passes it
  to `claim` (requires the claim-filter migration).
- `execution/store.mjs` — Supabase client wrappers mirroring
  `src/lib/db/coworker-chat.ts` for the worker's needs: `claim` (with
  `p_business_id`), `complete` (via `coworker_job_complete`),
  `fail` (terminal/retryable update), `reclaimStale` (via
  `coworker_jobs_reclaim_stale`), plus `getConversationById` and
  `listMessages` for adapters. Takes a Supabase client as an argument;
  no globals, no env reads inside the functions.
- `execution/adapters.mjs` — the adapter registry contract
  (`registerAdapter`, `coworkerAdapterFor`) mirroring
  `src/lib/coworker-channels/registry.ts`: unknown channel returns
  null (never throws), so one unrunnable row fails on its own terms
  and the batch continues.
- `execution/loop.test.mjs`, `execution/store.test.mjs` — `node:test`
  suites pinning the loop contract and the store call shapes (run: `node --test execution/loop.test.mjs execution/store.test.mjs` from `vps/coworker-worker/`).
- This plan document.

Deliberately NOT in this PR: the turn route, any provider adapter, the
claim-filter migration, the heartbeat table, the deploy-script change,
and any change to the central worker. Those are the Phase 2a/2b
follow-ups listed above. The foundation here is channel-independent and
unblocks all of them.
