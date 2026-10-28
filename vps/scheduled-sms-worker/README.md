# Per-tenant scheduled-SMS worker (VPS service)

Sends ONLY this business's `scheduled_sms` rows. The central sweep
(`supabase/functions/scheduled-sms-sweep`, every minute) claims due rows
from a shared queue for all businesses; one tenant's bulk scheduled sends
can delay another tenant's. This service moves dispatch to the tenant's
own VPS, scoped to its `business_id`.

## Status

**Phase 1 (this PR): execution-port design + foundation only.**

- `EXECUTION_PORT_PLAN.md` — full design: inventory, credentials,
  sending windows, port strategy, phased plan, testing strategy.
- `lib/dispatch.mjs` — ported pure dispatch helpers (tier gate,
  GSM-safe body normalization, segment/unit metering, destination
  country/multiplier/denylist, metered-units composer). No Supabase
  client, no network.
- `lib/telnyx.mjs` — minimal Telnyx send seam (POST /v2/messages,
  idempotency-key encoding, `from` omitted when empty so Telnyx picks
  from the profile pool).
- `lib/*.test.mjs` — 18 tests, zero dependencies
  (`npm test` / `node --test lib/`).

NOT yet here (Phase 2): the poll loop, the claim RPC call, the full
`dispatchOne` gate chain (opt-out, do-not-contact, cap reserve/release,
cap alert, auto-reload recovery, outbound-log insert), RCS-first sends,
group MMS, or the service scaffolding (Dockerfile, docker-compose,
service spec, redeploy route). The scoping PR for this service
(sibling, `cursor/vps-scheduled-sms-worker`) owns that scaffolding;
this PR's `lib/` drops into it. If the scoping PR lands first, the
`lib/` directory merges cleanly alongside its `worker.mjs`.

## Env (Phase 2 worker)

- `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (service role; bypasses RLS)
- `BUSINESS_ID` (this VPS's business; worker ONLY claims that business's rows)
- `TELNYX_API_KEY` (platform key, shared; per-business profile/from come
  from `business_telnyx_settings` per row, with env fallbacks)
- `SMS_WORKER_POLL_MS` (default 60000: the central sweep ticks every minute)
- `SMS_WORKER_CLAIM_LIMIT` (default 25: matches `SCHEDULED_SMS_BATCH_SIZE`)

## Safety invariants (ported from the central sweep, must survive the port)

1. Never send early: the claim query enforces `send_at <= now()`; the
   worker trusts `send_at` (absolute timestamptz) and never reinterprets
   timezones at dispatch.
2. Never double-text: the Telnyx idempotency key `scheduled_sms:<id>`
   (encoded to `[A-Za-z0-9_-]`) plus the `sms_outbound_log` row (unique
   on `scheduled_sms_id`) make stale-claim retries safe.
3. Fail closed on compliance: an opt-out or do-not-contact lookup error
   cancels/fails the row, never sends.
4. Meter before sending: reserve `scheduledSmsUnits` (segments x
   destination multiplier) before the Telnyx call; release the slot if
   the send fails.
5. One bad row never wedges the batch: each row's failure marks that row
   and the loop moves on.
