# Scheduled-SMS execution port plan (VPS worker)

Follow-up to the scheduled-SMS VPS worker scoping PR. The scoping PR
provides the service scaffolding (Dockerfile, docker-compose, poll loop
skeleton, service spec, redeploy route). This document covers the
execution port: moving the actual send logic from the central Edge
Function to the per-tenant VPS worker. Phase 1 (this PR) is the design
plus ported pure helpers and the Telnyx send seam, with tests. The full
`dispatchOne` port is Phase 2.

## 1. Inventory: what the central sweep does today

### Entry point

- `supabase/functions/scheduled-sms-sweep/index.ts` (52 lines, thin
  wrapper): cron auth, env plumbing, calls `processDueScheduledSms`
  every minute (see `20260726000001_schedule_scheduled_sms_sweep.sql`).
- `supabase/functions/_shared/scheduled_sms.ts` (345 lines): all
  dispatch logic. Dependency-injected (structural Supabase client +
  `fetchFn`) so it is unit-tested under the shared vitest coverage gate.

### Claim

- RPC `claim_due_scheduled_sms(p_limit)` (migration
  `20260726000000_scheduled_template_sms.sql`): claims due rows
  globally, ordered by `send_at`, `FOR UPDATE SKIP LOCKED`, limit
  clamped 1..100. Batch size per sweep run: 25
  (`SCHEDULED_SMS_BATCH_SIZE`).
- A `sending` row whose claim is older than 10 minutes is presumed
  orphaned (sweep died mid-dispatch) and is reclaimable. The Telnyx
  idempotency key makes the retried send safe.
- **No business filter today.** The VPS worker needs
  `claim_due_scheduled_sms(p_limit, p_business_id)` (same pattern as
  the AiFlow `p_business_id` follow-up). Dependency: the claim-filter
  migration PR. Until it lands, the VPS worker cannot safely claim
  without racing the central sweep.

### Row shape (`scheduled_sms` table)

`id, business_id, to_e164, body` (1..1600 chars), `send_at`,
`status` (pending / sending / sent / canceled / failed), `error`,
`telnyx_message_id`, `claimed_at`, `sent_at`, plus `created_by`:
`owner` (dashboard "Send later"), `sms_coworker` (the schedule_text
tool), or `warm_call_followup` (a missed warm call deferred for quiet
hours). `created_by` decides whether the body is GSM-normalized on
the way out (see §4).

### Per-row gate chain (`dispatchOne`)

Each failure marks THAT row and moves on; one bad row never wedges
the batch:

1. **Stale-claim guard.** The `sms_outbound_log` row (unique on
   `scheduled_sms_id`) is the durable "Telnyx accepted this" marker,
   written before the queue row flips to `sent`. If a previous attempt
   delivered but the sent-mark failed, short-circuit to `sent` here:
   never reserve a second metered slot, never double-post.
2. **Tier.** `businesses.tier` must be `standard` or `enterprise`
   (scheduled SMS is a Standard/Enterprise perk). A downgrade between
   scheduling and dispatch voids the perk: row fails.
3. **CTIA opt-out.** `sms_is_opted_out` RPC → `canceled`
   (`recipient_opted_out`), not failed. A lookup error fails toward
   NOT sending.
4. **Do-not-contact.** `isContactDoNotContact` → `canceled`
   (`do_not_contact`). Lookup error fails closed.
5. **Telnyx config.** `business_telnyx_settings` gives the tenant's
   `telnyx_messaging_profile_id` and `telnyx_sms_from_e164`; env
   fallbacks `TELNYX_MESSAGING_PROFILE_ID` / `TELNYX_SMS_FROM_E164`
   cover tenants without dedicated config. Missing API key or profile
   → failed (`no_messaging`).
6. **Metered cap reserve.** `try_reserve_sms_outbound_slot` with
   `scheduledSmsUnits` (segments x destination multiplier, §3). On a
   monthly-cap hit, `retrySmsReserveAfterAutoReload` attempts a
   synchronous SMS pack purchase; if still capped, `sendCapAlertOnce`
   fires the once-per-period alert and the row fails (`sms_cap`).
7. **Telnyx send.** `telnyxSendSms` with idempotency key
   `scheduled_sms:<id>`, encoded to the Telnyx charset at the send seam.
   RCS-first when the tenant has an approved RCS agent id AND the send
   is single-recipient, no-media, with a concrete `fromE164`
   (automatic SMS fallback). On send failure, the reserved slot is
   released.
8. **Outbound log + mark sent.** Insert into `sms_outbound_log`
   (source `owner_scheduled`, so the message renders inline in the
   conversation thread), then mark the row `sent` with `sent_at` and
   `telnyx_message_id`. A failed log insert must NOT mark an
   already-delivered send as failed (worst case: one extra reserved
   slot on reclaim; the Telnyx key still prevents a duplicate text).

### Dependencies (`_shared/`)

| Module | Role in dispatch | Port class |
|---|---|---|
| `scheduled_sms.ts` | Claim + gate chain + dispatch | Stateful (Phase 2) |
| `telnyx_sms_compliance.ts` (`telnyxSendSms`) | Telnyx send, RCS-first, compliance | Send seam (this PR, SMS subset) |
| `telnyx_idempotency_key.ts` | Key encoding | Pure (this PR) |
| `ai_flows/compliance.ts` (`gsmSafeSmsText`) | Body normalization | Pure (this PR) |
| `sms_text_units.ts` | Segment/unit math | Pure (this PR) |
| `sms_destination_rates.ts` | Country resolution, multipliers, denylist | Pure data (this PR) |
| `do_not_contact.ts` | Do-not-contact lookup | Stateful (Phase 2) |
| `channel_settings.ts` (`resolveRcsAgentId`) | RCS agent resolution | Stateful (Phase 2) |
| `cap_alerts.ts` | Once-per-period cap alert | Stateful (Phase 2) |
| `sms_cap_recovery.ts` | Auto-reload reserve retry | Stateful (Phase 2) |
| `telnyx_permanent_failure.ts` | Permanent vs retryable errors | Stateful (Phase 2) |
| `sms_international_gateway.ts`, `alpha_sender.ts` | Intl gateway from-number | Stateful (Phase 2) |

## 2. Telnyx credential handling

- **Platform API key (shared).** The central sweep uses one
  `TELNYX_API_KEY` from env for all tenants. The VPS worker uses the
  same key from the VPS `.env` (same trust model as chat-worker: the
  worker runs in a trusted tenant environment). There are no
  per-tenant Telnyx API keys today; introducing them is out of scope.
- **Per-business messaging profile + from number.** Resolved per row
  from `business_telnyx_settings` (`telnyx_messaging_profile_id`,
  `telnyx_sms_from_e164`), with platform env fallbacks. This is how
  10DLC registration attaches: each business's messaging profile
  carries its 10DLC campaign registration (the $19.50 one-time carrier
  registration fee is the pass-through for that registration). The
  worker must never substitute another tenant's profile: the row's
  `business_id` is the only lookup key, and the worker only claims
  its own `business_id`.
- **From-number omission.** When `fromE164` is empty, the `from` key
  is OMITTED from the Telnyx payload so Telnyx picks a sender from the
  profile's number pool. Sending `""` would 400.
- **RCS agent id.** Resolved per row from
  `business_channel_settings.rcs_agent_id` (Phase 2). RCS-first is
  not in this PR's send seam; the HQ pilot must not ship without it
  or RCS tenants silently downgrade to SMS.

## 3. Metering, carrier fees, and destinations

- **Telnyx bills per part:** GSM-7 160 chars single / 153
  multi-segment; UCS-2 70 / 67. MMS is one flat message at ~2.2x the
  blended per-part cost (`MMS_TEXT_UNITS = 2.2`).
- **Metered units** = `smsTextUnits(finalBody) x
  smsDestinationMultiplier(country)`. Computed on the FINAL body
  handed to Telnyx (after GSM normalization), matching what the
  carrier actually bills. The same value goes to the reserve RPC and
  to the release RPC on a failed send.
- **Destination multipliers** are sell price / $0.008787 blended
  per-part, one decimal, for above-floor countries only (DK 18.3, FI
  17.2, NL 17.2, BE 15.9, CZ 15.7, SE 14.1, RU 13.3, RO 10.7, CL 10.5,
  PL 9.5, BR 9.2, IE 6.8, GB 6.3, LT 6.3, AU 5.7, ZA 5.2, CN 3.5, TH
  3.5). Everything else multiplies by 1.
- **Denylist** (enforced in SQL inside
  `try_reserve_sms_outbound_slot`, mirrored here for display/tests):
  CU, KP, SO, SL, GN, GW, ST. Satellite/premium ranges
  (+881/+882/+883/+979) have no dial-code entry and refuse as
  `destination_unknown`.
- **Why GSM normalization is a cost control, not cosmetics.** One
  non-GSM character (a curly apostrophe, an em dash, the U+202F
  `Intl.DateTimeFormat` puts before AM/PM) re-encodes the whole
  message as UCS-2 and cuts the per-segment budget from 153 to 67,
  doubling the metered cost while looking identical. Coworker-queued
  bodies get the `gsmSafeSmsText` pass; owner-typed bodies stay
  verbatim (their composer warns about encoding as they type, and
  quietly rewriting someone's own words is a different thing from
  cleaning up the model's).

## 4. Sending windows, quiet hours, and timezones

- **The schedule IS the window.** `scheduled_sms` rows carry an
  absolute `send_at` (timestamptz). The claim query enforces
  `send_at <= now()`; there is no second window check at dispatch.
  The VPS worker must honor `send_at` as-is and never send early.
- **Timezone conversion lives at schedule creation, not dispatch.**
  The dashboard API accepts an ISO timestamp and stores the absolute
  instant as UTC (`send_at: sendAt.toISOString()`); the owner's local
  time is resolved to that instant client-side before it reaches the
  API. Dispatch must never reinterpret `send_at` in another
  timezone. (Brett's Flow B lesson, Oct 28 2026: a stored time
  interpreted in the wrong zone shifts delivery by hours. For
  scheduled SMS the analogous risk is a dashboard conversion bug, not
  a dispatch bug, and dispatch-side "correction" would double it.)
- **Quiet hours are enforced at enqueue, not dispatch.**
  `warm_call_followup` rows are created with `send_at` deferred past
  quiet hours by the AiFlow worker at enqueue time. The scheduled-SMS
  worker does not need its own quiet-hours table; it trusts `send_at`.
- **Stale-claim reclaim is the only time-based dispatch rule:** a
  `sending` row unclaimed for 10 minutes is reclaimable, and the
  idempotency key + outbound-log guard make the retry safe.
- **Poll cadence:** the central sweep ticks every minute. The VPS
  worker should poll at the same cadence (60s default) so migrated
  tenants see no delivery-latency regression. Claiming 25 rows per
  tick matches `SCHEDULED_SMS_BATCH_SIZE`.

## 5. Port strategy (recommendation: Node.js port)

Three options were considered:

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| **(a) Node.js port** (this PR) | Matches the `node:24-alpine` base of every other VPS service; `@supabase/supabase-js` works in Node; the dispatch surface is small (345-line module + pure helpers, vs AiFlow's ~15k lines); no new runtime on the VPS | Duplicates the `_shared/` helpers (second copy to keep in sync) | **Recommended** |
| (b) Deno on the VPS | Reuses `_shared/` code directly, no duplication | Second runtime in the VPS image; `_shared/` modules import `deno.land` std URLs and `npm:` specifiers that need a Deno runtime; diverges from every other VPS service | Rejected |
| (c) Shared execution module | Single copy for edge + VPS | Requires restructuring `_shared/` imports across all edge functions; blast radius far beyond SMS; the Deno/Node import split is the hard part, not the code | Rejected for SMS; revisit only if a second worker needs the same module |

**Sync discipline for option (a).** The ported helpers are verbatim
logic with a header naming the central source file. The
worker-integration fixture matrix (which already keeps the Deno
copies, the `src/` copies, and the SQL `sms_dial_codes` table in
agreement) gains these Node copies as a fourth leg: any central
change to a ported helper must port here in the same PR, or the
matrix test fails. The metered-units composer (`scheduledSmsUnits`)
is the highest-value fixture: a divergence there silently over- or
under-charges tenants against their monthly cap.

## 6. Phased plan

- **Phase 1 (this PR): design + foundation.** This document; `lib/`
  with the pure dispatch helpers, the Telnyx SMS send seam, and 18
  tests. No Supabase client, no network, no claim loop.
- **Phase 2: full `dispatchOne` port.** Port the gate chain (§1) to
  Node with `@supabase/supabase-js`: claim via
  `claim_due_scheduled_sms(p_limit, p_business_id)` (needs the
  claim-filter migration), tier/opt-out/do-not-contact lookups, cap
  reserve/release + auto-reload recovery + cap alert, outbound-log
  insert, RCS-first sends, international gateway from-number,
  permanent-failure classification. Keep the central sweep's exact
  failure strings (`tier_not_allowed`, `recipient_opted_out`,
  `do_not_contact`, `no_messaging`, `sms_cap:<reason>`,
  `telnyx_<status>`) so dashboards and logs stay comparable.
- **Phase 3: HQ pilot + fallback.** Deploy to one opt-in tenant
  (HQ). Central claim exclusion for the migrated tenant (so the
  central sweep and the VPS worker never race). Heartbeat +
  fallback sweeper (same pattern as the AiFlow follow-ups): if the
  VPS worker misses heartbeats, the central sweep resumes claiming
  that tenant's rows until it returns. Fake-Telnyx contract tests
  (§7) gate the pilot.
- **Phase 4: tier rollout + central retirement.** Enterprise, then
  Standard (Starter has no scheduled-SMS perk: the tier gate fails
  every row, so Starter tenants never get the worker). After 2 weeks
  stable, the central sweep claims only unmigrated tenants; the
  fallback sweeper remains permanently as the dead-VPS net.

## 7. Testing strategy

- **Unit (this PR, 18 tests, `npm test`).** Tier gate, GSM
  normalization (smart punctuation, U+202F, short-emoji keep,
  long-message strip), `dispatchBody` creator split, segment math
  (GSM 160/153, UCS-2 70/67, MMS 2.2), longest-prefix country
  resolution (1242 beats 1, satellite null), multipliers, denylist,
  metered-units composition, idempotency encoding (colon/plus to
  dash, 255 truncation, empty omits header), Telnyx payload shape
  (`from` omitted when empty, included when configured), non-2xx
  surfacing, missing-credential throws. Fake fetch only; no real
  Telnyx calls.
- **Contract (Phase 2).** Same fixture rows through central
  `dispatchOne` and VPS `dispatchOne`: same outcomes, same
  `scheduledSmsUnits`, same failure strings, same log rows.
- **Idempotency (Phase 2).** Deliver once, fail the sent-mark,
  reclaim after 10 minutes, re-dispatch: exactly one Telnyx message
  (fake Telnyx counts by idempotency key), one metered slot, row
  ends `sent`.
- **Cap (Phase 2).** Exhausted tenant: reserve fails, alert fires
  once per period, row fails, no Telnyx call. Telnyx failure after
  reserve: slot released, row failed.
- **Fallback (Phase 3).** Kill the VPS worker mid-batch: rows
  reclaim after 10 minutes, central sweep picks them up, no
  duplicates, no drops.
- **Live pilot (Phase 3).** HQ tenant, real Telnyx, small scheduled
  batch: delivery receipts match, thread rendering (`owner_scheduled`
  log rows) matches, cap ledger matches central history.

## 8. Dependencies on other PRs

- Scoping PR (`cursor/vps-scheduled-sms-worker`, sibling in
  progress): Dockerfile, docker-compose, `worker.mjs` poll loop,
  service spec, redeploy route. This PR's `lib/` drops into it.
- Claim-filter migration: `claim_due_scheduled_sms(p_limit,
  p_business_id)` (same pattern as the AiFlow claim-filter
  follow-up). Phase 2 is blocked on it.
- Heartbeat + fallback sweeper PRs (same pattern as the AiFlow
  follow-ups). Phase 3 is blocked on them.
- Deploy-script integration (`vps/scripts/deploy-client.sh`):
  new tenants get the worker automatically; existing tenants get it
  via the fleet redeploy route. Standard/Enterprise only (Starter
  has no scheduled-SMS perk).

## 9. Out of scope for this PR

RCS-first sends, group MMS, media URLs, international gateway
alpha-sender resolution, permanent-failure classification, cap
alerts, auto-reload recovery, the claim loop, and any change to
central sweep behavior. Central behavior is unchanged by this PR:
it adds files under `vps/scheduled-sms-worker/` only.
