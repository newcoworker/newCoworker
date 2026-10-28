# AiFlow execution port plan: central Edge Function → per-tenant VPS worker

## Status

This document is the design for Phase 2 of the VPS AiFlow worker (PR #2131
scaffolding). It covers the execution port: moving run-step execution from
`supabase/functions/ai-flow-worker/index.ts` (~15,390 lines) into the VPS
worker (`vps/aiflow-worker/`), so a tenant's VPS executes only its own runs.

**This PR ships the design plus a proof-of-concept, not the full port.**
The PoC is `src/send-sms-dispatch.mts` + `src/send-sms-dispatch.test.mts`:
the shared planner plus a Node dispatcher for one step type (`send_sms`,
plain 1:1 `to` case), with 8 passing tests. Everything else in this plan is
follow-up work, broken into the phases below.

## Recommendation: import the shared modules, port only the IO layer

**Recommended approach: (b) shared module, with a finding that makes it
stronger than expected: no extraction is needed.**

The `_shared/ai_flows/` modules already run unmodified under Node 24.
Verified by experiment (Oct 28, 2026, Node v24.22.1), not by assumption:

- `planStep` from `steps.ts` runs under Node: a `send_sms` step plans to
  `{ kind: "send_sms", to: "+16023131823", body: "Hi Test, welcome!" }`
  with template rendering and phone validation intact, and rejects a
  fictional 555 number exactly as the central worker does.
- `timeWindowDecision` from `quiet_hours.ts` runs under Node: inside-window
  returns allowed; outside-window returns the correct next-open resume time
  (09:00 America/Phoenix the next day).
- `telnyxSendSms` from `telnyx_sms_compliance.ts` runs under Node with an
  injected mock fetch, producing the exact Telnyx request
  (`POST https://api.telnyx.com/v2/messages` with `to`, `text`,
  `messaging_profile_id`, and no `from` key when no sender is configured).

Why this works, structurally:

1. **The planner/IO split already exists.** `steps.ts` is documented as
   "the PURE half of the step catalog": `planStep` turns a definition step
   plus run scope into a normalized `StepAction` describing the single side
   effect to perform. The Edge Function's `runStep` is a thin IO dispatcher
   switching on `action.kind`. The port reuses the pure half wholesale and
   ports only the dispatcher functions, one action kind at a time.
2. **No Deno-only APIs in the shared tree.** A sweep of all 60
   `_shared/ai_flows/` modules plus the `_shared/` modules the worker
   imports found zero `npm:` / `jsr:` / `https:` imports and zero
   `Deno.*` calls except dual-runtime env getters that already handle both
   runtimes (`g.Deno ? g.Deno.env.get(name) : g.process?.env?.[name]` in
   `gateway_token.ts`, `resend_api_base.ts`, `residency.ts`,
   `telnyx_sms_compliance.ts`). `engine.ts`'s header states the intent:
   "Dependency-free so it runs identically in the Deno ai-flow-worker and
   the telnyx-sms-inbound trigger hook."
3. **The pure modules already run under Node in CI.** Vitest's config
   includes `supabase/functions/_shared/**/*.ts` in coverage, and tests
   like `tests/ai-flows-steps.test.ts` import the planner directly.
4. **Node 24 runs TypeScript natively.** Type stripping is unflagged in
   Node 22.18+/23.6+/24 for erasable syntax, which is what the shared
   modules use. No build step is needed to import them; the VPS worker
   Dockerfile already uses `node:24-alpine`.
5. **Vendor clients are already dual-runtime.** `telnyxSendSms` takes an
   injectable `fetchImpl`; `fetch` is native in Node 24; `@supabase/supabase-js`
   is already a dependency of the VPS worker's `package.json`.

### Option analysis

| Option | Verdict | Rationale |
|---|---|---|
| (a) Port step handlers to Node.js (rewrite) | Rejected | Duplicates ~15k lines and the 21k-line shared tree. Every central fix would need a parallel VPS fix; drift is guaranteed. The planner/IO split exists precisely so this is unnecessary. |
| (b) Shared module: VPS worker imports `_shared/` directly, ports only the IO dispatcher | **Recommended** | Proven by experiment (see above). Single source of truth for planning, templating, validation, quiet-hours math, and vendor clients. The port becomes: run loop + dispatcher functions, action kind by action kind. |
| (c) Run Deno on the VPS worker | Rejected | Would also run the shared modules (they are Deno-style already), but adds a second runtime to the VPS fleet. The scaffold is already Node (Dockerfile, `package.json`, npm Supabase client), the repo's CI/Vercel runtime is Node 24, and Node 24 type stripping removes the only reason to need Deno. The only Deno-specific bits in the chain are `Deno.env.get` (VPS worker uses `process.env`) and the `serve` HTTP import (the VPS worker polls, it does not serve HTTP). |

### What the port actually is

Not a 15k-line rewrite. Three pieces, in size order:

1. **Run loop + run-state machine** (from `executeRun` in `index.ts`, ~1/3 of
   the file's logic): claim via RPC, pause gate (business `is_paused`
   defers without burning an attempt), flow load + disabled/deleted gates,
   step iteration with `current_step` advancement, branch/goal control flow,
   completion/cancel accounting, attempt budgets, stale-reclaim interplay.
2. **IO dispatcher functions** (the `runStep` switch + one function per
   action kind): each is a thin wrapper around a vendor client or a DB
   write. Ported one action kind at a time, most critical first.
3. **Packaging** (prerequisite, see below): the VPS worker must be able to
   import the shared tree at deploy time.

What stays central (not ported): webhook ingestion (Telnyx/Meta inbound),
cron triggers that enqueue runs (schedule triggers, email polls, SMS
inbound), and the fallback sweeper that picks up runs from dead VPS
workers. Those enqueue work; the VPS worker executes it.

## Inventory: `_shared/ai_flows/` modules (21,466 lines, 60 files)

All modules are pure or dual-runtime; none needs adaptation for Node
beyond the import path. Grouped by role (sizes are lines):

**Core planner (the port's foundation, already proven under Node):**
- `types.ts` (1,990): the canonical `AiFlowDefinition` / `FlowStep` shapes.
- `steps.ts` (2,570): `planStep`, the pure step catalog. Turns a step +
  scope into a `StepAction`. This is the single most important reuse.
- `engine.ts` (1,765): trigger evaluation, template rendering, phone
  normalization (`normalizeNanpToE164`, `normalizeMxToE164`,
  `coerceDialableE164`), extraction helpers. Dependency-free by design.
- `schedule.ts` (134): schedule-trigger math (`scheduleDue`), pure.
- `quiet_hours.ts` (422): flow time-window math (`timeWindowDecision`),
  pure, fails open on bad config.

**Control flow and run semantics (pure):**
- `branching.ts` (190), `goal_events.ts` (421), `routing.ts` (419),
  `reentry.ts` (403), `run_context.ts` (466), `reply_binding.ts` (398),
  `response_stop.ts` (230), `test_mode.ts` (325), `worker_kick.ts` (108),
  `trigger_url_dedupe.ts` (70), `backfill.ts` (31).

**Communication helpers (pure planning + compliance copy):**
- `warm_call.ts` (1,120), `follow_up_reply.ts` (951),
  `contact_events.ts` (530), `extract_recovery.ts` (471),
  `lead_alert_header.ts` (267), `untextable_sms.ts` (204),
  `compliance.ts` (174), `contact_ref.ts` (284), `contact_said.ts` (228),
  `customer_called.ts` (224), `owner_direct.ts` (43),
  `owner_failure_text.ts` (35), `claim_failure_alert.ts` (258),
  `offer_identity.ts` (302), `offer_reminders.ts` (142),
  `industry_source.ts` (77), `browse.ts` (378),
  `calendar_check.ts` (50), `call_guards.ts` (148),
  `call_capture.ts` (85), `call_outcome.ts` (140),
  `call_outcome_meta.ts` (131), `capacity_retry.ts` (57),
  `claim_owner_gate.ts` (148), `claim_timeframe.ts` (189),
  `clinic_sheet_mark.ts` (73), `expired_claim.ts` (303),
  `homelight_claim.ts` (173), `homelight_contact_retry.ts` (355),
  `late_claim.ts` (855), `page_markers.ts` (150),
  `reach_rotation.ts` (69), `referral_identity.ts` (653),
  `roster_availability.ts` (292), `roster_match.ts` (64),
  `screenshot_guard.ts` (68), `staff_numbers.ts` (254),
  `voice.ts` (120), `approval_options.ts` (180),
  `booking_precheck_hold.ts` (257), `extracted_contact.ts` (153),
  `meta_capi.ts` (100), `reminder_clock.ts` (157),
  `stale_offer.ts` (170), `telemetry_decisions.ts` (104),
  `birthday.ts` (114), `wait_reply_resume.ts` (196),
  `wait_for_call_resume.ts` (28).

**Shared vendor/IO modules the dispatcher reuses (dual-runtime):**
- `telnyx_sms_compliance.ts` (`telnyxSendSms`, injectable fetch),
  `resend_api_base.ts`, `gateway_token.ts`, `residency.ts`,
  `channel_settings.ts` (`resolveRcsAgentId`), `sms_text_units.ts`,
  `sms_destination_rates.ts`, `sms_international_gateway.ts`,
  `contact_key.ts`, `voice_outbound.ts`, `leads/public_lead_source.ts`.

Portability note: every module above was checked for `Deno.*` calls and
`npm:`/`https:` imports. The only `Deno.*` hits are the dual-runtime env
getters listed in the recommendation, plus a comment in
`follow_up_reply.ts`. Nothing in the planner closure blocks Node.

## Inventory: step types and dispatcher action kinds

The planner (`steps.ts`) switches on **48 step types**; the dispatcher
(`runStep` in `index.ts`) switches on **33 action kinds**. The distinction
matters for phasing: some step types collapse to one action (e.g. all
`math` variants → `set_vars`), and some control-flow steps (`branch`,
`goal`) are handled by the run loop, not the dispatcher switch.

**Planner step types (48):** round, less_than, add, subtract, multiply,
divide, date_add_minutes, date_diff_days, extract_url, browse_extract,
extract_text, doc_extract, email_extract, send_sms, reply_to_comment,
send_whatsapp, share_document, run_agent, send_email, email_organize,
notify_owner, notify_lead_owner, approval_gate, http_call, warm_call,
route_to_team, browse_action, recall_url, sleep, follow_up_cadence,
wait_for_reply, place_ai_call, branch, upsert_customer, classify,
generate_image, update_contact, math, check_calendar, goal,
arm_voice_transfer, voice_brief, wait_for_call, ring_handoff,
voice_ai_intake, voice_transfer, outbound_call.

**Dispatcher action kinds (33):** set_vars, browse, extract_text,
email_extract, doc_extract, send_sms, send_whatsapp, reply_to_comment,
send_email, email_organize, share_document, run_agent, notify_owner,
notify_lead_owner, arm_voice_transfer, voice_brief, wait_for_call,
http_call, check_calendar, await_approval, warm_call, route_to_team,
browse_action, recall_url, upsert_customer, update_contact, classify,
generate_image, goal, sleep, follow_up_cadence, wait_for_reply,
place_ai_call.

**Most critical for the Phase 2 HQ pilot** (HQ's own flows + the incident
that motivated this work): `send_sms` (Brett's text follow-up, the highest
volume step), `warm_call` (Ramon Hayes "Reply 1" flow), `place_ai_call`,
`check_calendar` (the Oct 28 timeout that caused the 671-run retry loop;
the VPS worker must preserve the calendar-check timeout and retry
behavior exactly, since a VPS-side timeout has the same retry cost),
`notify_owner`, `wait_for_reply`, `branch`, `goal`.

## Phased port plan (estimated 2-3 PRs after this one)

**Phase 2A (this PR): design + send_sms PoC.** Shared planner import
proven under Node; plain 1:1 `send_sms` dispatcher with mocked-transport
tests. No production behavior change.

**Phase 2B (next PR): run loop + full send_sms + packaging.**
- Run loop: claim via `claim_ai_flow_runs` with the `p_business_id`
  filter (migration from PR #2131 follow-ups), pause gate, flow
  load/disabled/deleted gates, step iteration, `current_step`
  advancement, completion/cancel, attempt accounting, stale-reclaim
  interplay (15-min window), telemetry + system-log parity.
- Full `send_sms`: roster resolution (toAgentName / toAgentNameValue /
  toRef via Supabase), quiet-hours deferral, compliance suffix, RCS-first
  routing, outbound SMS logging, group MMS.
- Packaging prerequisite (must land before any VPS deploy of the
  worker): the fleet redeploy packer only ships single files from under
  `vps/` (`packExtraFile` refuses non-regular files, and
  `tracedExtraFile` scopes to `vps/`), so the shared tree cannot be
  packed as-is. Two options, in preference order:
  1. **Vendored sync (recommended for Phase 2):** a sync script copies
     the shared import closure into `vps/aiflow-worker/shared/`, with a
     CI check that fails when the vendored copy is stale. Zero deploy-path
     changes; the worker dir stays self-contained.
  2. **Pack-mechanism extension (cleaner long-term):** extend the packer
     to ship a directory tree from `supabase/functions/_shared` and add
     it to the redeploy route's `outputFileTracingIncludes`. Touches the
     deploy path shared by all services; defer until the worker is proven.

**Phase 2C: remaining communication steps.** `send_email` (Resend),
`send_whatsapp`, `notify_owner`, `notify_lead_owner`,
`reply_to_comment`, `email_organize`, `share_document`. These share the
comms scaffolding from 2B (quiet hours, logging, compliance).

**Phase 2D: AI and browse steps.** `run_agent`, `classify`,
`extract_text` / `email_extract` / `doc_extract`, `generate_image`,
`browse` / `browse_action` / `recall_url`, `http_call`. The browse steps
call the tenant's `aiflow-render` sidecar over the Docker network (same
hostname contract as the central worker's render URL template).

**Phase 2E: voice and control-flow steps.** `place_ai_call`, `warm_call`,
`wait_for_call`, `voice_brief`, `arm_voice_transfer`, `route_to_team`,
`ring_handoff` / `voice_ai_intake` / `voice_transfer` / `outbound_call`,
plus `sleep`, `follow_up_cadence`, `wait_for_reply`, `branch`, `goal`,
`check_calendar`, `upsert_customer`, `update_contact`, `math` (→
`set_vars`), `await_approval`. Voice steps are last because they touch
the voice bridge and Telnyx call state, the highest-risk surface.

**Phase 2F: HQ pilot, then tier rollout (per PR #2131's migration path).**
Deploy to one opt-in tenant (HQ). The central worker's claim query must
exclude tenants with active VPS workers (the `vps_worker_active` flag or
heartbeat-freshness check from #2131 follow-ups) to avoid double-claiming.
Monitor for duplicates and drops via telemetry + system logs for 2 weeks
before the next tier.

## Testing strategy: parity, not just correctness

The VPS worker must produce the same outputs and side effects as the
central worker for the same flow definition and run scope. The strategy,
in order of strength:

1. **Planner parity tests (proven by this PR's PoC).** Same step +
   scope → same `StepAction` from the shared planner, run under Node.
   These are free: the planner is shared code, so parity holds by
   construction, and the tests guard against import drift.
2. **Dispatcher tests with mocked transports (proven by this PR's PoC).**
   Every dispatcher function takes an injectable transport
   (`fetchImpl` for Telnyx/Resend/Meta, a Supabase client interface for
   DB reads). Tests assert the exact request shape and the outcome shape
   the central worker produces. No test sends a real SMS, call, or email.
3. **Shadow mode (Phase 2B).** Before a tenant migrates, the VPS worker
   plans that tenant's due steps and compares its planned actions against
   the central worker's recorded actions, without executing. Any mismatch
   blocks migration for that tenant.
4. **Pilot monitoring (Phase 2F).** HQ tenant only: duplicate-send
   detection (same run + step executed twice), drop detection (run
   claimed but never completed), and stale-reclaim timing. The central
   fallback sweeper (heartbeat stale > 5 min) must not double-claim runs
   the VPS worker already completed; the `FOR UPDATE SKIP LOCKED` claim
   plus the rechecked `status = 'queued'` filter from PR #2130's
   double-claim fix are what prevent this.
5. **Existing vitest suite as a gate.** The repo's `tests/ai-flows-*.test.ts`
   suite already covers the planner under Node; the VPS worker's PRs must
   not regress it. (Note: the local repo's `node_modules` is broken as of
   Oct 28, 2026, so vitest could not run locally for this PR; CI is the
   gate. The PoC tests use built-in `node:test` and need no install.)

## What remains after this PR

- Phase 2B: run loop, full `send_sms`, packaging decision + implementation.
- Phases 2C-2E: remaining action kinds, in the order above.
- Phase 2F: HQ pilot, central claim exclusion, tier rollout.
- Companion follow-ups from PR #2131 (unchanged): `p_business_id`
  migration for `claim_ai_flow_runs`, heartbeat table + fallback sweeper,
  deploy-script integration, staging VPS end-to-end test.

## Related

- PR #2131: VPS AiFlow worker scaffolding + design (this plan extends it).
- PR #2130: Fair AiFlow claim (the double-claim fix the pilot relies on).
- Incident Oct 28, 2026: Brett's 671-run backlog; `check_calendar` timeout
  behavior must be preserved exactly in the VPS worker.
