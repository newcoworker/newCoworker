# Social Post VPS Worker: Execution Port Plan

Follow-up to the `vps/social-post-worker` scoping PR (scaffolding: polling
loop only, no execution logic). This document inventories the central
publishing engine, decides the hard questions (token handling, claim
scoping, coexistence), and phases the port. The proof-of-concept code in
`src/` ports the two pieces that carry the no-duplicate guarantee: the
Meta Graph client subset and the pure publish state machine.

> NOTE ON README: the scoping PR owns `vps/social-post-worker/README.md`.
> When this PR lands after it, add one line to that README's design section:
> `See EXECUTION_PORT_PLAN.md for the execution port design and phased plan.`
> This PR deliberately does not create a README, so it rebases cleanly onto
> the scoping PR.

## 1. What the central engine does today

Source of truth: `src/lib/social/publish.ts` (934 lines),
`src/lib/social/db.ts`, `src/lib/meta/client.ts` (Graph v25.0, 15 s timeout),
`src/lib/blog/publish.ts`. Call chain:

```
pg_cron (per minute) → Edge `social-post-sweep`
  → Next.js POST /api/internal/social-post-sweep
  → processSocialPostSweep() in src/lib/social/publish.ts
```

One pass does three jobs, in order:

### 1a. Promote and publish due posts

- Due scan (`listDueScheduledPosts`): `status = 'scheduled'` AND
  `publish_at <= now`, platform filter (`instagram` / `facebook`), excluding
  businesses with that platform's publish switch off, ordered by `publish_at`
  ascending, **limit 20**.
- Each due post is promoted `scheduled → publishing` via a **guarded
  transition** (an owner cancel racing the promotion wins cleanly; only one
  promoter can win a row).
- Instagram two-step (`publishOne`):
  1. Load the tenant's Meta connection (must be `active`, with
     `instagram_account_id` and a page token, else fail with plain-words
     guidance, not a transient error).
  2. Resolve the media URL: uploaded images live in the private
     generated-images bucket as `/api/dashboard/images/<biz>/<file>` refs and
     are signed fresh at publish time (1 h TTL) so a post scheduled weeks
     out never carries a rotted link; plain https URLs pass through.
  3. `POST /{ig_user_id}/media` (image_url + caption) → container id.
  4. **Persist `ig_creation_id` BEFORE the publish call.** This is the
     invariant the whole crash-recovery story rests on: if anything after
     this point is interrupted, the stale pass can ask Meta for the
     container's truth instead of guessing.
  5. Poll container `status_code` up to 4 attempts × 4 s (Meta downloads
     the image asynchronously; a fresh container is often IN_PROGRESS).
  6. `FINISHED → POST /{ig_user_id}/media_publish` → `ig_media_id` +
     best-effort permalink. Stamp `published` (+ `published_at`,
     `ig_media_id`, `ig_permalink`, `error_detail = null`) via a guarded
     `publishing → published` transition so exactly one resolver wins.
- Facebook one-step (`publishFacebookOne`): `POST /{page_id}/photos`
  (url + caption + published=true) → photo id + feed story id. The feed id
  is patched onto the row **before** the status flip, so a crash after Meta
  accepted the photo still resolves to `published`.
- The Facebook/Instagram publish switches live in blog settings
  (`facebook_page_publish_enabled`, `instagram_page_publish_enabled`);
  the due scan excludes switched-off businesses per platform.

### 1b. Resolve in-flight `publishing` rows

`listPublishingPosts`: `status = 'publishing'`, oldest `started_at` first,
limit 20. Rows younger than the **2-minute resume grace** are left alone
(the pass that claimed them is still working). Past grace, the container's
`status_code` decides (see the decision table in §4, ported as
`resolveInFlightDecision` in `src/publish-core.mjs`):

| Container status | Action |
|---|---|
| PUBLISHED | Stamp `published` (the post is live even if our publish response was lost) |
| FINISHED | Publish it NOW (a container publishes at most once, so this can never duplicate) |
| ERROR / EXPIRED | Stamp `failed` with an image hint |
| IN_PROGRESS / "" and age < 15 min | Wait (a later pass retries) |
| Any status, age >= **15-min stale window** | Dead-letter `failed` |
| No container id, or no reachable connection, age >= 15 min | Dead-letter `failed` with a duplicate-check warning |

### 1c. Recheck published posts for deletion

Published posts with `ig_media_id` set, `removed_at IS NULL`, published
within the last **45 days**, whose `removed_check_at` is null or older than
**6 hours**, batch **15** per pass. This is why the sweep runs every minute
yet costs almost nothing on a quiet fleet: each live post is asked about
four times a day, and a quiet fleet makes zero Graph calls on most beats.

### 1d. Error taxonomy (the no-duplicate guarantee)

- **Ambiguous** (`upstream_timeout`, `upstream_unreachable`): the publish
  call may have landed after the response was lost. **Never stamp failed**;
  leave the row `publishing` and let container-status resolution decide.
  Stamping failed here would invite a duplicate re-schedule, and a duplicate
  feed post is worse than a manual retry.
- **Token dead** (Meta code **190** only, deliberately narrow): report via
  `reportMetaCallFailure` (flags the connection, surfaces "reconnect"
  guidance). Never a 4xx in general, never a timeout: a false 190 tells a
  paying customer their integration is broken.
- **Permission denied** (Meta codes 10, 200, 299): honest message differs
  from a dead token; do not send the owner to redo an OAuth flow that was
  never the problem.
- **Terminal**: everything else stamps `failed` with `error_detail`
  truncated to 500 chars.
- A timeout on the **Facebook** photo POST also leaves the row `publishing`:
  the photo may have landed, and posting again would duplicate it.

## 2. Port strategy: clean Node.js port, not a shared module

**Recommendation: port the engine to plain Node.js in `vps/social-post-worker/`,
reusing the decision logic in `src/` but not importing Next.js code.**

Why not a shared module with the central engine:

- The central engine is entangled with the Next.js server runtime:
  `createSupabaseServiceClient` (`@/lib/supabase/server`), `@/lib/db/*`
  helpers, `@/lib/image-tools/handlers` (storage signing), `@/lib/logger`,
  `@/lib/meta/token-health`. Extracting a runtime-neutral core would mean
  rewriting those seams anyway, for two runtimes instead of one.
- The VPS worker's dependencies are small and stable: `@supabase/supabase-js`
  (service role, RLS bypass, same as the aiflow-worker scaffold), Node's
  built-in `fetch` + `crypto`, and the Meta Graph API. A port is ~600 lines
  of engine + ~150 lines of Graph client, not the 15k-line AiFlow case.
- The pure decision logic (due selection, in-flight resolution table, error
  taxonomy) is runtime-free by construction; this PR ports it first, with
  tests, so the later I/O port is a thin shell around already-verified
  decisions.

What the port reuses verbatim (semantics, not imports): status lifecycle
(`draft → scheduled → publishing → published/failed/cancelled`), guarded
transitions, container-before-publish invariant, grace/stale windows,
batch limits, error taxonomy, and the 500-char `error_detail` truncation.

## 3. The hard questions, decided

### 3a. Meta token handling: decrypt on the VPS

- Tokens live in `meta_connections.page_token_encrypted`, encrypted with
  AES-256-GCM under `SECRETS_ENCRYPTION_KEY` (base64url, 32 bytes), format
  `enc:v1:<iv>:<tag>:<ct>` (`src/lib/crypto/secret-encryption.ts`).
  Decryption fails closed: an encrypted value with no key configured throws
  instead of silently passing ciphertext to Meta.
- **Decision: ship `SECRETS_ENCRYPTION_KEY` in the VPS `.env` at deploy
  time and decrypt on the VPS with Node's built-in `crypto`.**
  Rationale: the VPS is already a trusted tenant environment (it holds the
  Supabase service role key, same trust model as chat-worker). Decrypting
  on the VPS keeps the page token out of every network hop and keeps the
  worker self-contained: no central token endpoint to become a new shared
  bottleneck or a new secret-distribution service.
- Alternatives rejected:
  - *Central token endpoint (VPS fetches a decrypted token per publish)*:
    reintroduces a central dependency on the publish hot path and puts the
    plaintext token on the wire on every call.
  - *Per-tenant scoped Meta tokens*: the right long-term hardening, but
    Meta's token model does not offer a publish-only scoped token per
    tenant today; defer to a hardening follow-up, do not block the port.
- Rotation implication: rotating `SECRETS_ENCRYPTION_KEY` requires
  updating every VPS `.env` via fleet redeploy. Until rotation tooling
  exists, treat the key as deploy-time configuration, never bake it into
  the image.

### 3b. Claim scoping: query filter, no RPC migration needed

Unlike AiFlow (which needed a `p_business_id` filter on the
`claim_ai_flow_runs` RPC), social publishing claims via **guarded status
transitions + filtered selects**, both of which already scope by business:

- The VPS worker's due scan adds `.eq("business_id", BUSINESS_ID)` to the
  `social_posts` select (the central scan has no business filter; the VPS
  one must).
- The in-flight scan likewise filters to its own business.
- Promotion and outcome stamps already scope by `(business_id, id)` and
  only win from the expected prior status, so a central pass and a VPS
  pass racing the same row cannot double-publish: exactly one wins the
  `scheduled → publishing` transition.
- **No database migration is required for claim scoping.** The only
  migration-adjacent work is the shared worker-heartbeat table if the
  fallback design (§3d) uses one table across worker types.

### 3c. Cadence: poll every 60 s, matching the per-minute sweep

Publishing is a two-Graph-call pipeline, so cadence is the pace. The VPS
worker polls on a 60 s loop (same as the central per-minute sweep). The
container-readiness poll (4 × 4 s) and the 2-min resume grace / 15-min
stale windows are unchanged. A VPS worker that polls faster would only
burn Graph calls against the recheck budget; one that polls slower would
delay scheduled posts past their `publish_at`.

### 3d. Fallback: central sweep covers stale-heartbeat tenants

- The VPS worker heartbeats every 60 s (same protocol as the aiflow-worker
  heartbeat design: `(business_id, worker_type, last_seen_at)`; if the
  heartbeat table is shared across worker types, key it by both columns).
- The central sweep keeps running for unmigrated tenants. For migrated
  tenants, the central due/in-flight scans **exclude businesses with a
  fresh heartbeat** (the "central claim exclusion" follow-up, mirroring
  AiFlow's item 5) and **include businesses whose heartbeat is stale
  (> 5 min)**. Because promotion is guarded, a fallback pass racing a
  just-recovered VPS worker cannot duplicate a post; it can only lose the
  transition and move on.
- If the VPS is down, its posts wait (they do not block other tenants).
  That is the correct failure mode: a tenant's outage is contained to
  that tenant, and the fallback bounds the delay to the heartbeat staleness
  threshold plus one sweep beat.

### 3e. What stays central

- **Blog publishing / stagger** (`blog-publish-sweep`): creates
  `social_posts` rows (platform instagram/facebook, staggered `publish_at`)
  from blog posts. Rows created centrally are picked up by the VPS worker
  like any owner-scheduled row. The stagger job itself is a cross-post
  concern, not a per-tenant publish queue, and stays central.
- **Webhook ingestion and OAuth**: Meta webhooks and the OAuth connect
  flow land centrally; the VPS worker never exposes a public endpoint.
- **Token health reporting**: `reportMetaCallFailure` writes
  `token_invalid_at` and surfaces reconnect guidance. The VPS worker must
  replicate this write (same table, same semantics) when it sees a 190,
  so a dead token is flagged no matter which worker observed it.

## 4. Proof of concept in this PR (`src/`)

This PR ports the two runtime-free pieces, with tests. Everything else in
§1 is a thin I/O shell around these decisions in Phase B.

- `src/meta-graph.mjs` - Graph client subset: `MetaApiError`
  (`request_failed | upstream_timeout | upstream_unreachable`, plus
  `status`, `metaCode`, `metaSubcode`), 15 s timeout via AbortController,
  `createInstagramMediaContainer`, `getInstagramContainerStatus`,
  `publishInstagramMedia`, `publishFacebookPagePhoto` (with the
  `post_id`-falls-back-to-photo-id rule), `getInstagramMediaPermalink`
  (best-effort), and the classifiers `isMetaTokenDead` (190 only),
  `isMetaPermissionDenied` (10/200/299), `isAmbiguousGraphError`
  (timeout/unreachable). Fetch is injectable for tests.
- `src/publish-core.mjs` - pure state machine:
  - `selectDuePosts(rows, nowIso, { platforms, disabledBusinessIds, limit })`
    mirrors `listDueScheduledPosts` (status, publish_at, platform,
    disabled-business exclusion, publish_at order, limit 20).
  - `selectInFlightPosts(rows, { limit })` mirrors `listPublishingPosts`
    (status publishing, started_at order, limit 20).
  - `resolveInFlightDecision({ startedAt, now, containerStatus, hasContainerId, hasConnection })`
    encodes the §1b table, including the 2-min grace and 15-min stale
    boundaries.
  - `classifyPublishError(err)` encodes §1d: `ambiguous | token-dead |
    permission-denied | terminal`.
  - `buildContainerParams(post, imageUrl)` maps a post row to the
    container-create call (v1: single image only; reels/carousels extend
    `media_type` later, matching the central `media_type in ('image')`
    check).
- Tests: `node --test src/*.test.mjs` (Node ≥ 22, no test framework dependency).
  Run from `vps/social-post-worker/`.

## 5. Phased plan

- **Phase A (this PR):** plan + POC (`meta-graph`, `publish-core`) + tests.
  No central behavior change, no VPS deployment.
- **Phase B (next PR):** full engine port in `worker.mjs`: Supabase I/O
  (due/in-flight/recheck selects with `business_id` filter, guarded
  transitions), media-URL signing (Supabase Storage signed URL, 1 h TTL),
  token decryption (Node `crypto`, AES-256-GCM, `SECRETS_ENCRYPTION_KEY`
  from `.env`), token-health reporting on 190, structured logging. Reuse
  `src/` modules unchanged; add integration tests with a stubbed
  Supabase client and stubbed fetch.
- **Phase C (pilot PR):** deploy to ONE opt-in tenant (HQ) with central
  claim exclusion for that tenant (§3d). Verify: no duplicates (container
  id persisted before publish), no drops (every due post settles to
  `published` or `failed` within one stale window of its `publish_at`),
  permalink backfill works, token-dead reporting fires on a revoked token.
- **Phase D (rollout PRs):** tier by tier (Enterprise → Standard →
  Starter). After 2 weeks stable, the central sweep becomes fallback-only
  (stale-heartbeat tenants + unmigrated tenants).
- **Follow-up hardening (separate):** per-tenant scoped credentials if
  Meta's token model ever supports them; key-rotation tooling for
  `SECRETS_ENCRYPTION_KEY` across the fleet; shared heartbeat table
  keyed by `(business_id, worker_type)` if not already built by the
  AiFlow heartbeat PR.

## 6. Testing strategy

- **Unit (this PR):** pure decision logic + stubbed-fetch Graph client.
  Every branch of the §1b table and §1d taxonomy has a test, including
  the grace/stale boundaries and the ambiguous-error "leave publishing"
  rule (the highest-value test in the file: it guards the no-duplicate
  invariant).
- **Contract (Phase B):** same fixtures through the VPS engine and the
  central engine produce the same outcomes (same status stamps, same
  `error_detail` truncation, same container-before-publish ordering).
  Run the central engine's existing vitest suite unchanged; the VPS
  engine gets an equivalent fixture suite, not a shared import.
- **Pilot (Phase C):** one tenant, real Meta API, shadow comparison: for
  each due post, record the VPS worker's outcome and confirm the central
  sweep would have produced the same one (it must not also act: central
  exclusion is verified by the absence of competing transitions in
  `system_logs` / row `updated_at` churn).
- **No-duplicate proof:** the invariant is structural, not statistical:
  a container publishes at most once, the container id is persisted
  before any publish call, and every outcome stamp is guarded on the
  row still being `publishing`. Any test that breaks one of those three
  fails the suite by construction.
