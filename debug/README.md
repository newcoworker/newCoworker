# `debug/` — operational & diagnostic scripts

One-shot TypeScript scripts for inspecting and operating the **live** per-tenant
VPS fleet (Rowboat + chat-worker + Ollama). They are run locally with
[`tsx`](https://github.com/privatenumber/tsx), read credentials from the
repo-root `.env`, and talk to the fleet over the Hostinger API + SSH.

> ⚠️ **These touch production.** They read the service-role Supabase key from
> `.env` and decrypt VPS SSH keys via `SECRETS_ENCRYPTION_KEY`, and several of
> them recreate containers on live tenant boxes. Read what a script does
> before running it.

These scripts are intentionally **not** part of the app bundle and are **not**
covered by the test suite (Vitest coverage is scoped to `src/lib/**`). The
shared, reusable bits they depend on live in tested modules:
`src/lib/db/vps-ssh-keys.ts`, `src/lib/hostinger/*`.

## Prerequisites

`.env` (repo root) must contain at least:

| Var | Used for |
| --- | --- |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | look up VPS SSH keys, enqueue/inspect chat jobs |
| `SECRETS_ENCRYPTION_KEY` | decrypt `vps_ssh_keys.private_key_pem` / `residency_backup_keys.passphrase` (G5 envelope). Anything that SSHes **fails closed without it** |
| `HOSTINGER_API_TOKEN` | resolve each VPS's public IP (optional `HOSTINGER_API_BASE_URL`) |

Run from the repo root, e.g. `tsx debug/<script>.ts`.

> 💸 **`GOOGLE_API_KEY` on the laptop must be the `internal-ci-debug` key** —
> anything here that calls Gemini directly (bench-\*, classify-probe, the
> local e2e suite) is engineering spend, not tenant traffic; AI Studio →
> Spend keeps it separable per key. The PRODUCTION tenant key lives in
> `GOOGLE_API_KEY_TENANTS`, which `scripts/redeploy-deploy-client.ts`
> prefers when writing tenant boxes — never swap the two. See
> [docs/GEMINI-SPEND.md](../docs/GEMINI-SPEND.md).

## Internal test tenant: New Coworker (HQ, internal)

All smoke/e2e-style scripts default to the **New Coworker (HQ, internal)**
tenant (`8f3a5c21-7e94-4b6a-9d02-c4e8b1f6a37d`, srv1806097, DID
+1 602 313 1823) — our own dogfood tenant that also serves the homepage demo
voice line and the site webchat. There is deliberately **no separate smoke
tenant or box anymore**: the old "NCW Flow Test" tenant (no DID, no box) and
the KVM1 smoke clone were retired when HQ was onboarded
(`scripts/oneshot/onboard-hq-tenant.ts`, Jul 16 2026).

Consequences to keep in mind:

- Smokes that write (memory rules, SMS sends, LLM turns) land on HQ's own
  budget/history by default — never a customer's. Pass an explicit
  `businessId` only when debugging a specific tenant.
- HQ is **long-lived**: don't bulk-delete its rows. `flow-test-reset.ts` is
  scoped to the test flow's runs for exactly this reason.
- The flow harness (`flow-test-setup/kickoff/reset`) layers on top of HQ and
  never creates the business or buys a DID.

### HQ's box is SHARED hardware (Jul 2026)

`srv1806097` (VM **1806097**, KVM1: 1 vCPU / 4GB) also hosts **JobArms**, our
own second product. The registry is
[src/lib/vps/shared-hardware.ts](../src/lib/vps/shared-hardware.ts); it is the
only shared box in the fleet, and no customer box may ever join it.

What JobArms owns there: `jobarms-render.service` and
`cloudflared-jobarms.service`, bound to `127.0.0.1:8085`, files under
`/opt/jobarms-render` and `/var/lib/jobarms-render`, fronted by a tunnel in the
**JobArms** Cloudflare account (`browser.jobarms.com`). It is namespaced end to
end and shares no secret, port, or config directory with our stack. Removing it
is `systemctl disable --now jobarms-render cloudflared-jobarms`.

Three things to keep in mind:

- **Anything that re-images this box destroys it, with no backup of ours to
  restore.** `debug/migrate-vps-size.ts` now refuses without
  `--shared-box-ack`, the admin-panel migration refuses outright, and
  provisioning logs a `Provisioning a CO-TENANTED box` warning. If you re-image
  it deliberately, tell whoever owns JobArms to redeploy.
- **The box is resource-tight by decision.** Two Chromium sidecars on 4GB with
  one core, and HQ answers the homepage demo voice line over Gemini Live, which
  is the least forgiving neighbor there is. When HQ's voice or chat gets slow,
  read the `memory_headroom` posture check before blaming the voice bridge.
- **JobArms holds a decrypted copy of this box's SSH key.** Its deploy reads our
  `vps_ssh_keys` row for 1806097 and decrypts it with `SECRETS_ENCRYPTION_KEY`.
  That is the one place a credential of ours lives outside this repo, it was an
  explicit decision, and it applies to this internal box only. Rotating HQ's
  keypair means the JobArms deploy needs the new one.

## Security rules (agents & operators)

Non-negotiable rules for anyone — human or AI agent — running or writing
scripts here. They exist because this directory is the one place where
production secrets, root SSH, and tenant PII all meet.

- **`SECRETS_ENCRYPTION_KEY` is load-bearing and unrecoverable.** All stored
  SSH private keys and backup passphrases are AES-256-GCM ciphertext
  (`enc:v1:…`); reads fail closed on a missing/wrong key
  ([src/lib/crypto/secret-encryption.ts](../src/lib/crypto/secret-encryption.ts)).
  The `.env` value must stay identical to Vercel's. Never regenerate it
  "to fix" a decrypt error — a new key cannot read old ciphertext, and there
  is no recovery path. Diagnose the mismatch instead.
- **Never print, log, or commit secret material.** PEMs, passphrases, and
  gateway tokens must not appear in script output, PR bodies, chat replies,
  or committed state files — print lengths or SHA-256 fingerprints instead
  (see `passphrase_sha256` / `identifierFingerprint` for the pattern). If a
  secret leaks into output, treat it as compromised and rotate.
- **SSH goes through the pinning layer.** New scripts must use
  [`sshExecPinned`](../src/lib/hostinger/ssh-pinned.ts) with the tenant's key
  row (as `redeploy-deploy-client.ts` does), never raw `sshExec` with the
  default accept-any policy. On `HostKeyMismatchError`: verify the box was
  legitimately re-imaged **before** clearing the pin
  (`updateVpsSshKeyHostKeyFingerprint(id, null)`); an unexplained mismatch is
  a possible MITM, not a nuisance to silence.
- **Custody states are contracts, not bugs.** A `residency_backup_keys` row
  with `custody='customer_held'` and a NULL passphrase is a deliberate,
  irreversible posture (the customer owns DR). Never "repair" it by minting a
  key; flipping back to `escrowed` is an admin decision that mints a NEW key
  and cannot read old dumps.
- **End-user identifiers are PII.** When operating the erasure/retention
  tooling (`/api/admin/data-deletion`, `src/lib/privacy/*`), keep phone
  numbers/emails out of logs, commits, and transcripts wherever possible —
  the audit trail deliberately stores only fingerprints; don't undo that by
  pasting the identifier elsewhere.
- **Respect the dry-run convention.** Destructive or spending scripts default
  to dry-run and require `--apply`; new scripts must follow the same shape
  and carry a ⚠️ line in the table above describing the blast radius.
- **`vps-exec.ts` is root on a live box.** Prefer a purpose-built script or a
  read-only tail (`rowboat-logs.ts`, `system-logs.ts`) over ad-hoc root
  commands; never use it to cat secrets off a box.

## Scripts

> **Start here for a recurring question.** Two investigations came up so often
> they were promoted out of chat and into tools: `audit-account.ts` ("what is
> this tenant's posture, and is anything quietly broken?") and `trace-sms.ts`
> ("they say they never got the text"). Both are read-only. If you find
> yourself running the same sequence of queries a second time, that is the
> signal to add a script here rather than re-derive it again.

| Script | What it does |
| --- | --- |
| `audit-flow-timezone-fields.ts` | **Which flows name a timezone they had to guess?** Sweeps every live `extract_text` field whose name reads as a timezone and reports two shapes separately: a CLOSED LIST enumerating regional zones (anyone outside it gets the nearest wrong one) and a GUESSING FALLBACK like "if unclear, return 'Eastern'" (turns "I do not know" into a confident wrong answer). Written after KYP Ads told a `Europe/London` lead her 2:00 PM UK call was "2:00 PM Eastern", then that no call was starting while hers was seven minutes away. Deliberately a detector, not a rewriter: the analogous phone-field seam already clobbered Amy Laidlaw's `phone_lead_type` gate, and a zone label has no checkable shape at all. `tsx debug/audit-flow-timezone-fields.ts [--all] [--json]`. Read-only. |
| `audit-call-integrity.ts` | **Did the AI voice both sides of a call, or hold a conversation with a recording?** Scans real transcripts for two signatures taken from the Aug 14 2026 HomeLight call: a role label the model wrote inside its own speech (`"Is that correct?user / Correct. I want to sell my house ASAP."`, which is it inventing the seller's reply and answering itself), and a call whose caller turns all read as machine output while the AI kept talking anyway. Exists because the fix for that call was a PROMPT change, and prompt adherence cannot be unit-tested: the unit tests prove the rules are present, not obeyed, and a live-model replay was tried and discarded because the failure lives on Gemini Live's audio channel and a text-mode stand-in passed identically with and without the fix. This cannot prevent a recurrence, only name one within a day. Run over 120 days it finds exactly two calls, both real (Jun 27 greeted a looping "press one" menu three times; Aug 14 is the incident), and no false positives. Exits non-zero on any finding. `tsx debug/audit-call-integrity.ts [--days N] [--business <uuid>] [--json]`. Read-only. |
| `audit-relay-contact-owners.ts` | **Which partner alert lines have been stamped with a contact owner?** A referral partner texts every lead in from one number, so that contact row is a relay, not a person; an `owner_employee_id` on it makes `route_to_team` hand every future lead from that partner to one teammate with no race. Infers a relay from behavior rather than naming (a sender that carried several DIFFERENT lead names), so a returning customer never trips it. Exists because this landed twice: Danfar (2026-08-10, extracted-but-empty `lead_phone`) and Amy C. (2026-08-14, `lead_phone` not extracted YET, since that flow races at step 5 and declares the var at step 6, costing 17 unraced referrals). Both holes are closed in `flowDealsInLeadPhone`; this proves they stay closed. Exits non-zero when it finds one. `tsx debug/audit-relay-contact-owners.ts [--all] [--json] [--min-leads N]`. Read-only; clear what it reports with `clear-contact-owner.ts`. |
| `audit-account.ts` | **One tenant's posture in one command**, replacing the dozen-query walk this used to take. Identity (ids, DID, box, roster, dossier pointer), every flow with enable state and step count, recent AiFlow runs bucketed by status with their errors, inbound/outbound volume and dead-lettered jobs, `system_logs` warnings/errors grouped by event, and Gemini spend by surface. `tsx debug/audit-account.ts --business <uuid> [--hours 72] [--json]`; `--list` prints every tenant's id. Read-only, Supabase only (no SSH). |
| `repeat-cognition.ts` | **Where are we paying a model to re-derive an answer we already have?** Reads two ledgers: repeated `business_knowledge_lookup` questions from `kg_retrieval_events` (normalized and grouped, reporting whether the answer was identical every time, so an unstable group is correctly ruled out as a cache candidate), and Gemini spend per surface from `gemini_spend_daily`, highest first. A high-call, low-variance surface is a candidate for deterministic replacement rather than a cheaper model (template: PR #826). `tsx debug/repeat-cognition.ts [--business <uuid>] [--days 30] [--min-repeats 2] [--json]`. Read-only, makes no model calls. |
| `trace-sms.ts` | **"They say they never got the text."** Merges `sms_outbound_log`, `sms_inbound_jobs` (with the assistant reply and job status), and the **Telnyx carrier verdict per message** into one timeline for a single number. The carrier column is the point: it is the only thing that separates "we never sent it" from "we sent it and the carrier dropped it". `tsx debug/trace-sms.ts --to +1… [--business <uuid>] [--since 72h] [--no-carrier] [--json]`. Accepts any pasted number format. Read-only. |
| `channel-liveness-report.ts` | **"We are sending alerts, but is anyone RECEIVING them?"** The read-only twin of the daily `channel-liveness-sweep`, sharing its `reportChannelLiveness` verbatim so the report can never disagree with the alarm: if this prints SILENT, that is exactly what the sweep would have written to admin System Errors. Per tenant, per channel, it reports whether a HUMAN has acted lately (an owner/teammate reply, a WhatsApp or Slack message from the alert audience, a non-admin dashboard read, an owner tap on an untracked alert link) rather than whether the send worked. That distinction is the whole point: KYP Ads had 16 of 16 owner alerts carrier-confirmed `delivered` to a Canadian number whose owner had moved to Hong Kong and no longer carried the SIM. Email is judged on bounces, never on replies, because owners do not answer alert mail and a prototype that assumed they did called email dead on nine of eleven tenants. `unused` (under 10 alerts in 30 days) and `undecidable` (no receipt yet) are first-class answers and are never folded into SILENT. `tsx debug/channel-liveness-report.ts [--business <uuid>] [--unhealthy-only] [--json]`. Strictly read-only; writes nothing and alerts nobody. |
| `push-live-alert.ts` | **Live push proof, NODE dispatcher.** Fires one real owner alert in-process through `dispatchUrgentNotification`, then prints the per-channel outcome so the push row can be read next to the others (which channels sent, which skipped and why, how many devices the push reached). `tsx debug/push-live-alert.ts <businessId> [kind]`. ⚠️ Not a simulation: it fans out to every channel the business has enabled, so it sends a real SMS and a real email alongside the push. Keep it on a business you own. |
| `push-edge-alert.ts` | **Live push proof, DENO dispatcher.** The sibling of the above, and the difference is the point: this POSTs a `coworker_logs`-shaped webhook body to the DEPLOYED `${SUPABASE_URL}/functions/v1/notifications`, so it exercises the edge mirror instead: a different runtime, a different copy of the fan-out, a different preferences reader, and the `/api/internal/push-send` bridge in between. The only way to exercise the pipeline `tsconfig.json` excludes. Rows are attributed by `payload.logId` rather than by timestamp, so what it prints is provably what that POST caused. `--watch` then waits for the tap and reports whether the receipt bound to the row, which is the check that caught the edge leg delivering pushes with no notification id (every tap recorded a click bound to nothing, and every other signal said healthy). Authenticates with `NOTIFICATIONS_WEBHOOK_TOKEN`, falling back to the service key: those are Edge Function Secrets, so a perfectly good local service key can still be rejected at the function. `tsx debug/push-edge-alert.ts <businessId> [taskType] [--watch]`. `--verify=<notificationId>` re-checks the receipt on an alert that already went out and sends nothing, which is also how you test a change to the watcher itself against a known-good tap. ⚠️ Without `--verify` it sends a real SMS and a real email alongside the push. |
| `update-all-vps.ts` | **Fleet rollout.** Updates the chat-worker on **every** active VPS to the latest `origin/main`. `--concurrency=N` to fan out, `--dry-run` to list targets. Exits non-zero if any box fails. |
| `deploy-worker.ts` | Same worker update for a **single** tenant: `tsx debug/deploy-worker.ts <businessId>`. |
| `smoke-rule.ts` | End-to-end check of owner-rule memory capture: enqueues a rule, waits for the worker, then polls `memory_md` until the rule lands. Capture is silent + async (background queue after the job is `done`, no reply confirmation), so this polls past `done`. |
| `smoke-owner-chat.ts` | End-to-end owner-chat queue smoke: `tsx debug/smoke-owner-chat.ts [businessId] ["question"]`. Enqueues a real `dashboard_chat_jobs` row, waits for the worker → Rowboat (→ Gemini) → reply, and prints owner-perceived latency + the reply. |
| `probe-gemini-owner.ts` | Direct Rowboat probe for the `OwnerCoworker` agent: `tsx debug/probe-gemini-owner.ts [businessId] [model] [reps] [--revert]`. Temporarily sets the agent's model in Mongo and times the chat turn through the llm-router. `--revert` restores the local model. |
| `gemini-model-eval.ts` | **Should we take a newer Gemini?** Lists Google's models (no `--model` flag: if 3.8 Flash or whatever ships next is on the key, it shows up), diffs `src/lib/gemini-model-pins.ts`, probes generateContent + OpenAI-compat + thinkingLevel, and prints adopt/wait/skip per worker at post-intro list price. `npx tsx debug/gemini-model-eval.ts [--json] [--out path]`. Exit 2 means open the tracking issue. Weekly Action: `.github/workflows/gemini-model-eval.yml`. |
| `follow-up-park-watch.ts` | **Has the parked follow-up mechanism (#1702) ever fired, and did it keep its promise?** Two server-side filtered selects on `ai_flow_runs` (runs carrying `__follow_up_requested_by`, and runs whose `last_error` is the self-send guard), then for each applied run the acks the asker was texted, the cadence run it enqueued, and the filed contact's tags. Prints evidence, not verdicts. Default window opens at the #1702 deploy; `--since 2026-08-28T00:00:00Z` must surface run `bafe79fc` or the detectors are broken. Read-only. Runs daily at 9am Phoenix as the follow-up-park-watch automation, which decides whether #1706 (the removal) is still needed: `.cursor/skills/follow-up-park-watch/SKILL.md`. |
| `reseed-workflow-agent.ts` | **Repoint a workflow agent's model** on already-provisioned tenants without a full re-provision. `--agent=NAME --model=MODEL` patches the agent's `model` in the Mongo `liveWorkflow`+`draftWorkflow`; targets one tenant (`--business=ID`) or the whole fleet (default). Idempotent, keyless-safe (`gemini-*` degrades to local on a keyless box), `--dry-run`/`--concurrency=N`. See below. |
| `logs.ts` | Tails the chat-worker's recent memory-capture / job logs: `tsx debug/logs.ts [businessId] [grepPattern]`. |
| `system-logs.ts` | **Unified log tail.** Reads the `system_logs` table (the same stream the admin "System Logs" card shows): every AI-serving component's rowboat/ollama/gemini/telnyx/aiflow events. `tsx debug/system-logs.ts [businessId] [--level=error] [--min-level=warn] [--source=aiflow] [--grep=telnyx] [--since=2h] [--limit=200] [--follow] [--json]`. Read-only, Supabase only (no SSH). |
| `check-ollama.ts` | Verifies Ollama is reachable from inside the worker container and the extraction model returns valid structured JSON. |
| `kg-backfill.ts` | Builds a tenant's memory knowledge graph (`memory_entities`/`memory_facts`) from its existing `memory_md` + `memory_archive_md` bullets, through the same resolution/supersedence path live capture uses. Dry-run by default; `--apply` writes (idempotent). Extraction bills the laptop `.env` engineering key, never the tenant budget. Run BEFORE flipping a tenant's `memory_graph_mode` to `shadow`. |
| `kg-backtest.ts` | **Read-only** knowledge-graph backtest: builds the graph in a LOCAL throwaway SQLite db (`node:sqlite`, zero Supabase writes, zero sends) from the tenant's memory bullets (optionally replaying owner chat turns through the capture classifier with `--replay-chat`), then replays real caller questions from `voice_call_transcript_turns` through BOTH retrieval paths (ranked markdown vs graph) and writes a side-by-side report to `test-results/`. The rollout gate before any tenant goes `shadow`/`active`. |
| `bump-timeout.ts` | Debug aid: overrides `MEMORY_CAPTURE_TIMEOUT_MS` on a tenant's worker `.env` and recreates the container. |
| `probe-extraction.ts` | Read-only: runs the current repo extraction prompt through a tenant's live Ollama for a set of scenarios and prints save/bullets + PASS/FAIL vs expectation. |
| `auth-contract-probe.ts` | Probes live Supabase Auth for the contracts the app is built on: password sign-in, secure-password-change refusing a bare update, `current_password` accepted with one (#1166), and the server's minimum length matching `PASSWORD_MIN_LENGTH`. Creates ONE throwaway confirmed user (random `@probe.invalid` address, random passwords, never printed) and deletes it in a finally block; no tenant rows touched. Run after any Supabase Authentication settings change. |
| `stripe-price-parity-probe.ts` | Read-only: retrieves every membership price/coupon the STRIPE_*_PRICE_ID / _INTRO_COUPON_ID envs name from LIVE Stripe and asserts amounts, intervals, and coupon type match src/lib/plans/tier.ts (contract = monthlyCents x months per term-interval; renewal = month x 1; intro coupon = amount_off of renewal minus contract). This is audit M1's falsification test, runnable. First run (2026-08-27) found STRIPE_STARTER_24MO_RENEWAL_PRICE_ID still on the pre-relaunch $16.99 (app quotes $19.99); zero starter subscribers exist, so it bites the FIRST starter-biennial signup. Run after any pricing or coupon change. |
| `check-vault-sync.ts` | **Drift check.** Compares Supabase `memory_md` against the VPS Rowboat agent prompt (Mongo `instructions`); reports whether the latest saved bullet reached the live agent. Read-only. |
| `read-cron-jobs.ts` | **Drift check.** Reads the LIVE `cron.job` rows over a direct Postgres connection (`DIRECT_DATABASE_URL`) and diffs each job's schedule + `timeout_milliseconds` against the migrations' effective values (schedules AND unschedules replayed in apply order). A green push-to-main run proves the migration executed, not that the live rows carry the new numbers; this is how you actually look. Also asserts `release_sms_inbound_jobs(uuid[])` exists. `tsx debug/read-cron-jobs.ts [--json]`; exit 1 on any drift. Read-only (session forced `default_transaction_read_only=on`). |
| `cron-http-stats.ts` | **Measurement.** Reads the LIVE `net._http_response` rows (pg_net's response log, ~6h retention) and prints per-route stats: volume, status codes, pg_net timeouts, and the route's self-reported `durationMs` (p50/p95/max), grouped by response-body shape since the table has no job column. This is where a cron chain's timeouts actually land (pg_net's `http_post` is async, so `cron.job_run_details` never sees them), and it is the evidence for shrinking `KNOWN_ABOVE_EDGE_CEILING`. Run it a few times across a day to catch the daily sweeps. `tsx debug/cron-http-stats.ts [--json]`; exit 1 if anything timed out or errored. Read-only (session forced `default_transaction_read_only=on`). |
| `resync-vault.ts` | **Recovery.** Forces a vault → VPS re-seed for one tenant (`<businessId>`) or `--all`. Use when `check-vault-sync.ts` reports drift. |
| `redeploy-aiflow-render.ts` | **Targeted aiflow-render rollout.** Refreshes `/opt/aiflow-render` (rsync + `docker compose up --build`) on **one** tenant VPS (`--business-id <uuid>`, default Amy) without re-running the full `deploy-client.sh` provisioner, so the box's `.env` secrets are preserved. Per box, NOT fleet-wide: it resolves a single box via `getActiveVpsSshKeyForBusiness`, so covering the fleet means one run per tenant. `--ref`, `--json`. Starter boxes have no render `.env` (policy-gated off KVM2) and abort; `--init-env` (with `AIFLOW_RENDER_TOKEN` in the caller env) seeds one for capability experiments like the KVM2 render-contention test. ⚠️ `--seed-token` (with `AIFLOW_RENDER_TOKEN` in the caller env) REPLACES the token line in the box's existing render `.env`, the remediation for bearers blanked by pre-2026-07-21 full redeploys (an empty token leaves `/render` + `/pdf` unauthenticated); the worker must hold the SAME value or its browse calls start 401ing. |
| `apply-ollama-context.ts` | **Fleet Ollama tuning applier.** Sets `OLLAMA_CONTEXT_LENGTH` in each box's systemd drop-in to the value `vps/scripts/bootstrap.sh` would write for that box's size (parsed out of bootstrap.sh itself, so the script can never disagree with the provisioner), then `daemon-reload` + `systemctl restart ollama` and verifies the value on the LIVE process via `/proc/<pid>/environ`. Needed because bootstrap.sh only runs at provision time: existing boxes kept Ollama's 4096 default, which silently truncates the local twin agents' prompts, and the `/v1` path the llm-router uses cannot pass `num_ctx` per request. Idempotent (a box already on the right value is left alone, service included). `--all` sweeps the fleet, `--business-id <uuid>` targets one, `--dry-run` lists. SKIPS a tenant whose AI budget fuse is tripped, since that is exactly when the box is serving local turns a restart would drop; `--force` overrides. kvm1 is skipped outright (no Ollama). Exit 0 only when every target ended up on the right value. Ongoing drift is now DETECTED automatically (the heartbeat reports the live Ollama process env and the posture route compares it against `EXPECTED_OLLAMA_ENV`), so this script is the remediation for a drift finding rather than something to run on a schedule. |
| `redeploy-voice-bridge.ts` | **Targeted voice-bridge rollout.** Installs `vps/voice-bridge` from this runner's checkout of `--ref` (default `origin/main`) into `/opt/voice-bridge`. The box does not fetch and needs no GitHub credentials: a missing ref aborts before SSH instead of rebuilding the tree already on the box. rsync excludes `.env`, `node_modules`, and `dist`, then `docker compose up --build` rebuilds only that container, so `STREAM_URL_SIGNING_SECRET`/`SUPABASE_*` stay intact. Verifies the contacts-aware bridge code landed and health-checks `:8090`. **`--all` sweeps the whole fleet** (sequential; one run per tenant, targeting each tenant's CURRENT box via `newestKeyPerBusiness`, so a re-provisioned tenant's retired rows are never deployed to). Before each box it checks `voice_active_sessions` and SKIPS a tenant with a call in progress, since the rebuild force-recreates the container and hangs up on whoever is mid-sentence; `--force` overrides. Exit 0 only when every targeted tenant rebuilt, so a skip is a non-zero exit rather than a silent "done". `--dry-run`. |
| `backfill-sms-customer-e164.ts` | **Data backfill.** Stamps `sms_inbound_jobs.customer_e164` from the Telnyx envelope sender for rows where it's NULL (AiFlow-suppressed / legacy Safe Mode inbounds). Those texts showed in the raw thread view but not on the contact page (which filters by the column). Idempotent — only touches NULL rows. Dry-run by default; `--apply` to write. |
| `backfill-nango-account-identity.ts` | **Data backfill.** Stamps `provider_account_email` / `provider_account_display_name` onto `workspace_oauth_connections.metadata` by asking each provider (Gmail profile, Graph `/me`, …) whose account the token is for — pre-fix Connect-UI rows were labeled with the dashboard login instead — and pushes the same identity to Nango (`patchConnection` end_user + tags) so Nango's dashboard "Customer" column matches. Idempotent — already-stamped rows skip the probe but still get the Nango push. Dry-run by default; `--apply` to write; `--business <uuid>` to scope. |
| `nango-audit.ts` | **Quota audit.** Diffs the platform Nango account against `workspace_oauth_connections` in both directions: Nango-side orphans (connection with no DB row — refused over-cap completes, pre-cleanup tenant deletions) burn the ACCOUNT-WIDE connection quota and are deleted with `--apply`; DB-side stale rows (row with no Nango connection) are report-only — the owner should reconnect or remove them from the dashboard. Dry-run by default. |
| `update-amy-aiflow-screenshot-email.ts` | One-shot AiFlow definition patch for a tenant's "ReferralExchange lead" flow: browse screenshot, gated owner emails (BS/QT/BS QT subject codes), and gated MMS `route_to_team` steps. Dry-run by default; `--apply` to write. Prints the previous definition for rollback. |
| `update-amy-aiflow-text-gate.ts` | One-shot AiFlow patch: adds a `sms_lead_type` browse field ("none" when the lead page shows no TEXT contact option) and re-points the approval_gate/send_sms `when` guards at it, so un-textable leads skip the SMS-to-lead branch while emails and routing still run. Dry-run by default; `--apply` to write. |
| `seed-aiflow-team.ts` | Seed or inspect a business's `ai_flow_team_members` roster (deterministic `route_to_team` selection + rotation). `tsx debug/seed-aiflow-team.ts <businessId> "Name=+1480..." --apply`; with no member args it just lists the roster in rotation order. |
| `probe-route-rotation.ts` | Read-only probe of the legacy Rowboat `route_to_team` selection path: replays the worker's exact preamble/payload against the tenant's chat endpoint to test escalation (growing `alreadyTried`) and first-pick fairness. Useful for verifying memory grounding after an llm-router or vault-sync fix. |
| `smoke-aiflow-screenshot.ts` | **Contained smoke test** of the screenshot pipeline: render-service capture over VPS localhost, `aiflow-screenshots` bucket upload → signed-URL round-trip → delete, and ai-flow-worker liveness (401 without cron auth). Sends no SMS/MMS/email. |
| `smoke-owner-email.ts` | **End-to-end smoke** of the AiFlow owner-mailbox email path: POSTs production `/api/aiflows/send-owner-email` exactly like the ai-flow-worker (bearer gateway token, **no Origin header**), so it also catches CSRF-exemption regressions on that route. **Important** — this is the only test shaped like the real worker call; a browser-shaped curl can pass while every worker send 403s. ⚠️ Sends a real email from the owner's connected mailbox. |
| `smoke-dashboard-sms.ts` | **End-to-end smoke** of the dashboard chat `send_sms` tool: enqueues a real `dashboard_chat_jobs` row asking the coworker to text a number, waits for worker → Rowboat (→ Gemini) → Telnyx, prints the reply. **Important** — exercises the full production SMS tool-call pipeline in one shot. ⚠️ Sends a real text (spend-cap gated). |
| `flow-test-setup.ts` | **AiFlow e2e harness (setup).** Lays the real-phone flow harness on the HQ tenant: staff-contact protection off, tester roster row, staff-assistant replies off, and a fresh TEST COPY of Truly's live Privyr flow (quiet hours widened). Never creates a business or buys a DID — asserts the HQ tenant + demo DID exist. Dry-run by default; `--apply` to write. |
| `flow-test-kickoff.ts` | **AiFlow e2e harness (run).** Enqueues one run of the HQ tenant's TEST COPY flow, simulating the Privyr "New Lead" alert email for the tester: `tsx debug/flow-test-kickoff.ts [scenarioLabel]`. One scenario at a time (parked runs share the tester's number). ⚠️ Texts the tester's real phone. |
| `flow-test-reset.ts` | **AiFlow e2e harness (reset).** Deletes the TEST COPY flow's finished runs (scoped by flow id — HQ is long-lived, so never business-wide) so the duplicate-lead guard treats the tester as fresh. `--all` includes parked/queued runs. |
| `roll-rowboat.ts` | **Rowboat-fork rollout** for one tenant: fetch + detached-checkout a SHA/branch in `/opt/rowboat/src`, rebuild + recreate the container, HTTP health check. **Important** — `deploy-client.sh` only builds Rowboat at first provision and the worker-rollout scripts never touch it, so this is the only way a fork fix reaches existing tenants short of a re-provision. ⚠️ Restarts the live Rowboat container. |
| `rowboat-logs.ts` | Tail a tenant's Rowboat container logs filtered by pattern (`tool\|webhook\|send_sms` by default): `tsx debug/rowboat-logs.ts [businessId] [pattern] [--since=15m] [--tail=40] [--raw]`. The Rowboat-side complement to `logs.ts`. **Important** — `--raw` dumps the last ~200KB of the window unfiltered, the go-to when you don't yet know which string to grep for (an unexplained failure whose log line matches no known keyword). Read-only. |
| `vps-exec.ts` | Run an arbitrary shell command on a tenant VPS over SSH: `tsx debug/vps-exec.ts <businessId> "<command>" [--timeout=120]`. The swiss-army knife behind ad-hoc fleet debugging (container status, env audits, fork-source inspection). ⚠️ Runs as root on a live box. |
| `provision-kvm2-smoke.ts` | **Experiment.** Buys + bootstraps a KVM2 (starter) VPS through the exact Hostinger API path production provisioning uses (public key → post-install script → `POST /api/vps/v1/virtual-machines` → poll running → Monarx → `vps_ssh_keys`), pointed at a scratch CLONE of a real business's vault (`--source`, default Amy) so starter hardware can be tested against real tenant data without touching the production box. Records teardown state in `debug/.kvm2-smoke.json`. `--adopt-vm <id>` skips the purchase and adopts an already-bought VM instead (runs Hostinger's setup endpoint with the same template/key/post-install payload — for boxes stuck in `initial` from an earlier attempt). Dry-run by default; ⚠️ `--apply` without `--adopt-vm` **charges the Hostinger account**. |
| `provision-kvm1-smoke.ts` | **Experiment (Phase E, concluded Jul 2026).** KVM1 twin of `provision-kvm2-smoke.ts`: buys (or `--adopt-vm`s) a KVM1 box, bootstraps the starter stack against a scratch clone of a real business's vault, then disables Ollama over SSH — proving the "starter = KVM1, Gemini-only, no local fallback" shape that is now the tier default. Records teardown state in `debug/.kvm1-smoke.json`. Dry-run by default; ⚠️ `--apply` **charges the Hostinger account**. |
| `migrate-vps-size.ts` | **Hardware migration.** Moves an existing business to a different VPS size (`--business <id> --size kvm2\|kvm8`) with no entitlement change: snapshot + SSH-tarball backup of the old box (fail-closed), pin `businesses.vps_size`, full `orchestrateProvisioning` at the pinned size (new SKU purchase, bootstrap with the right hardware profile, tunnel repoint), restore data, then stop the old VM + disable its billing auto-renewal (Hostinger removed immediate cancel 2026-01-12) and repoint `subscriptions.hostinger_billing_subscription_id` at the new box. Owner notifications suppressed unless `--notify-owner`; `--keep-old` leaves the old box running. Writes `debug/.migrate-vps-size-<businessId>.json`. Dry-run by default; ⚠️ `--apply` **charges the Hostinger account**. |
| `cancel-vps-billing.ts` | **Teardown.** Stops a VPS and cancels its Hostinger **billing subscription** (`DELETE /api/billing/v1/subscriptions/{id}`, `cancel_option=immediately`) — the same call the lifecycle/change-plan engines use to stop paying; stopping the VM alone does NOT stop charges. Targets `--state` (the KVM2 experiment box, incl. clone-row + key/script cleanup), `--vm <id>` (resolves the subscription via the billing list), or `--subscription <id>`. Dry-run by default; ⚠️ `--apply` **destroys the VM**. |
| `requeue-sms-deadletters.ts` | **Recovery.** Lists dead-lettered `sms_inbound_jobs` (age, attempts, sender, text preview, last_error) and resets them to `pending` with a fresh retry budget so the worker cron re-drains them — used after fixing an outage's root cause (e.g. the June 19 stale-gateway-token incident). Skips permanently-invalid rows unless targeted with `--error`. Filters: `--business <id>`, `--since <iso>`, `--error <substr>`. Dry-run by default; ⚠️ `--apply` makes the coworker send late replies to real customers. |
| `bench-local.ts` | **On-box local-model benchmark.** SSHes into a tenant VPS and replays reconstructed `/dashboard/chat` prompts against the box's own Ollama (native `/api/chat`, so prefill vs decode timing is split out). Defaults to the kvm8 config (`qwen3:4b-instruct`, `num_ctx=16384`); pass `--model llama3.2:3b --num-ctx 4096` to bench a KVM2/KVM4 box with its real config (model-suffixed output file so the qwen baseline isn't clobbered). Writes `.bench-results-local*.json`. Read-only. |
| `pull-cost-data.ts` | **Read-only cost/usage pull feeding the tier-economics canvas.** For one business (default Amy): the full Hostinger VPS catalog (every KVM SKU × term length), Supabase usage rollups (`daily_usage`, voice settlements, SMS both directions, Gemini spend-fuse rows, active subscription), and Telnyx invoice actuals via `/v2/detail_records` (last 90 days, per record type) so margin math uses invoice rates instead of list rates. Writes `.cost-data-<businessId>.json`. Flags: `--business <uuid>`, `--telnyx-days <n>`. Strictly read-only. |
| `smoke-voice-concurrency.ts` | **Voice-bridge concurrency smoke.** Opens N simultaneous fake-Telnyx media streams (default 3 — the standard tier's `maxConcurrentCalls`) against a tenant VPS's voice-bridge, each spinning up a REAL Gemini Live session, streaming 20 ms L16 frames at real-time cadence and counting two-way audio. Mints + signs real v2 stream URLs (nonce insert included), so it exercises the exact `telnyx-voice-inbound` handshake. Used to prove the KVM2 box sustains 3 concurrent calls. `--business <uuid>` (default: New Coworker HQ), `--calls N`, `--duration-s N`. ⚠️ Small Gemini Live spend + transcript/telemetry rows on the target business — keep it on the HQ tenant. |
| `flow-poll.ts` | Quick "what did the engine just do" poll: a business's 3 latest AiFlow runs, the newest run's executed steps, and a merged inbound/outbound SMS timeline for one number. `tsx debug/flow-poll.ts [businessId] [--phone +1…]` (defaults: HQ tenant, harness tester). Read-only, Supabase only. |
| `bad-phone-verify.ts` | **Live harness for the bad-phone-report AiFlow path** (route_to_team claim → wait_for_reply → classify → owner/lead emails). Subcommands `setup\|kickoff\|claim\|report\|unclaim\|status\|teardown`; claim/report/unclaim are exact mirrors of the signature-gated webhook writes, everything else is the real production stack. Defaults to HQ; `teardown` only disables the test flow. ⚠️ `kickoff` sends a real offer SMS to the tester + real emails. |
| `classify-probe.ts` | Matrix-walks lead replies through the REAL edge `buildClassifyPrompt` against real Gemini and prints ok/MISS per case — for validating category-wording tightenings before patching tenant flows. Edit `CATS`/`CASES` in the file. ⚠️ Small Gemini spend; no tenant writes. |
| `meeting-classify-score.ts` | Scores the meeting-minutes classifier against imported meetings whose real outcome you know: runs the REAL prompt N times per document and prints hits, plus an UNSTABLE flag when identical input gives different answers. `tsx debug/meeting-classify-score.ts [--runs N] <docId>[=signed|follow_up|not_a_fit|internal] ...`. Run it before touching `MEETING_CLASSIFY_GUARD`, the categories, or `buildMeetingClassifyInput`: two plausible fixes each scored WORSE than the bug they were meant to fix. ⚠️ Small Gemini spend; no tenant writes. |
| `box-verify.ts` | Read-only tenant-box check over pinned SSH: voice-bridge env caps, container status, bridge `:8090` health, free memory. `tsx debug/box-verify.ts [businessId]` (default HQ). |
| `vps-posture-check.ts` | **Read-only rehearsal of the daily VPS billing-posture cron** (`edge-vps-billing-posture`, 13:00 UTC), which otherwise only speaks through the ops email it sends when it finds something, so "is the fleet clean right now?" was a question you could only answer by waiting a day. Runs the real `checkVpsBillingPosture` with the same read deps as the production route, and swaps its only two write deps (`enableAutoRenewal`, `retireLapsedPoolVps`) for recorders that RESOLVE rather than throw: both call sites catch and degrade the finding's wording on failure, so a throwing stub would describe the stub instead of the fleet. Findings print exactly as production would classify them (lapse-risk vs advisory, via the module's own `isLapseRiskFinding`), anything the check believes it healed is labelled WOULD AUTO-HEAL, and the writes it skipped are listed separately. Sends no email and skips the route's `refreshVpsInventoryExpiresAt` write. `tsx debug/vps-posture-check.ts`. Strictly read-only. |
| `vps-auto-renew.ts` | Check (and with `--apply`, enable) Hostinger billing auto-renewal for a VPS: `tsx debug/vps-auto-renew.ts --vm <id> [--apply]`. Read-only by default; ⚠️ `--apply` commits the account to renewal charges. |
| `demo-testcall.ts` | Synthetic inbound call to a voice line (default: the HQ homepage demo line): originates via Telnyx from `TEST_CALL_FROM_E164`, lets the AI answer, prints the `call_control_id`. ⚠️ Real PSTN call + real Gemini Live session — keep it on the HQ demo line. |
| `webchat-rekey.ts` | Mint/read a business's webchat widget key and enable the widget with the newcoworker.com origins/theme (the script that re-keyed the site webchat onto HQ). Prints the public `ncw_pub_` key; the Vercel env flip is a separate step. `tsx debug/webchat-rekey.ts [businessId] [--apply]`. Dry-run by default. |
| `vercel-deploys.ts` | Read-only: list the latest Vercel production deployments + state (`--limit=N`). Handy post-merge to confirm the app deploy reached READY. |
| `vercel-env-set.ts` | Create/update one Vercel project env var: `tsx debug/vercel-env-set.ts --key NAME --value VALUE [--targets production,preview] [--apply]`. For non-secret config (`NEXT_PUBLIC_*`, Meta config IDs). Takes effect on the NEXT build — follow with `vercel-redeploy.ts`. Dry-run by default. |
| `vercel-redeploy.ts` | Redeploy the latest READY production deployment in place so new env vars take effect without a merge. Dry-run by default; ⚠️ `--apply` starts a real production build. |
| `zoom-reviewer-setup.ts` | Provision the Zoom Marketplace reviewer test account (idempotent): a confirmed-email auth user (password printed once) + the "Zoom Review Sandbox (internal)" business it owns. Connecting a calendar on the sandbox stays manual. Dry-run by default; `--apply` writes. |
| `meta-reviewer-setup.ts` | Provision the Meta App Review reviewer test account (idempotent, mirrors `zoom-reviewer-setup.ts`): a confirmed-email auth user (password rotated + printed on every apply) + the "Meta Review Sandbox (internal)" business it owns, so the reviewer lands on a real dashboard with the Meta connect flow. Dry-run by default; `--apply` writes. |
| `google-reviewer-setup.ts` | Provision the Google OAuth verification reviewer test account (idempotent, mirrors `zoom-reviewer-setup.ts`): a confirmed-email auth user with no MFA (password rotated + printed on every apply, per Google's no-authentication-blockers requirement) + the "Google Review Sandbox (internal)" business it owns, so Trust and Safety reviewers land on a real dashboard with the Google (Nango) connect flow and the `/integrations/google/review-test-plan` steps work end to end. Dry-run by default; `--apply` writes. |
| `meta-connection-probe.ts` | Read-only diagnosis of a business's direct Meta connection: decrypts the stored token and asks the Graph API what it carries — granted/granular permissions via `/debug_token` and the Pages on `/me/accounts`. Never prints token material. `tsx debug/meta-connection-probe.ts [businessId]` (default HQ). |
| `meta-claim-move.ts` | Move a Facebook Page claim (page/IG fields + page token) from one business's `meta_connections` row to another's without touching the Meta-side subscription; source drops to `pending`, destination goes `active`, and a failed destination write restores the source. Run with arguments reversed to move it back. ⚠️ Live connection rows. |
| `meta-activate-page.ts` | One-shot: finish a PENDING direct Meta connection whose Page doesn't appear on `/me/accounts` (business-portfolio-owned Pages). Mirrors `POST /api/integrations/meta` exactly: page token via the Graph page node, leadgen+messaging subscribe, linked-IG resolve, activate. `tsx debug/meta-activate-page.ts <businessId> <pageId>`. ⚠️ Subscribes the live Page. |
| `rcs-fallback-smoke.ts` | **One-shot smoke of the RCS→SMS fallback** in `sendTelnyxSms`: sends through the real helper with HQ's RCS-first config to a non-tester recipient, asserting Telnyx rejects the RCS leg and the helper re-sends as plain SMS (`result.channel === "sms"`). ⚠️ Sends a real text, metered against HQ. |
| `zoom-reviewer-smoke.ts` | Live smoke of the Zoom reviewer test plan on the sandbox business: book → reschedule → cancel on the connected calendar, leaving nothing behind; Zoom decoration exercised only when a Zoom connection exists. |
| `kyp-calendly-zoom-check.ts` | One-shot read-only probe: confirms KYP Ads' Calendly event types carry a Zoom location (native Calendly↔Zoom wiring), so link-mode bookings yield meetings with Zoom links. |
| `zoom-fetch-transcript.ts` | Fetch a Zoom meeting's cloud-recording transcript (.vtt) through a business's direct Zoom connection (`--meeting <id>`, `--business <uuid>`, defaults to HQ); writes to a gitignored `debug/.tmp-*` file. Requires the connection's grant to include `cloud_recording:read:meeting_transcript`. |
| `bench-kvm2-local.ts` | **KVM2-profile benchmark, no VPS needed.** Replays the same reconstructed `/dashboard/chat` prompts as `bench-local.ts` (Amy's owner instructions + memory from `.bench-context.json`) against the `docker-compose.kvm2.yml` Ollama (2 CPU / 8 GB caps, `llama3.2:3b`, `num_ctx=4096` to match a real starter box). Prereq `npm run integration:up-kvm2`; `KVM2_BENCH_QUICK=1` runs just the cold+warm base cell (full matrix takes hours on laptop Docker). Writes `.bench-results-kvm2-local.json`. Read-only / local-only. |

`_shared.ts` holds the common helpers (`loadEnv`, `makeHostingerClient`,
`resolveVpsIp`) and the canonical `UPDATE_WORKER_REMOTE` shell snippet that
defines "bring a worker up to `origin/main`", shared by `deploy-worker.ts` and
`update-all-vps.ts`.

## Updating the whole fleet

```bash
# Preview which VPS instances would be updated
tsx debug/update-all-vps.ts --dry-run

# Roll the latest main out to all of them (sequentially)
tsx debug/update-all-vps.ts

# …or a few at a time once there are many tenants
tsx debug/update-all-vps.ts --concurrency=4
```

The remote sequence is idempotent (fetch+reset `origin/main`, rsync the worker
source, reconcile the managed capture-env vars, rebuild/recreate the container)
and safe to re-run.

⚠️ **This rolls out `vps/chat-worker` ONLY.** It rsyncs `vps/chat-worker/` and
nothing else, so a `vps/voice-bridge` or `vps/aiflow-render` change shipped
this way silently does nothing: the run goes green and the box keeps the old
code. Those two sidecars deploy per tenant. The voice-bridge has its own fleet
sweep; aiflow-render still needs a loop:

```bash
# voice-bridge: whole fleet, sequential, skips tenants with a live call
tsx debug/redeploy-voice-bridge.ts --all --dry-run   # list targets first
tsx debug/redeploy-voice-bridge.ts --all

# aiflow-render: no --all yet, so loop the tenants yourself
for b in <uuid> <uuid> <uuid>; do
  tsx debug/redeploy-aiflow-render.ts --business-id "$b"
  tsx debug/box-verify.ts "$b"
done
```

`--all` targets each tenant's CURRENT box: `vps_ssh_keys` holds one row per
BOX and a re-provisioned tenant has several, so the sweep collapses them with
`newestKeyPerBusiness` (nine rows, four tenants at the time of writing).
Deploying the raw list would patch retired boxes and report success.

It also skips any tenant with a call in progress (`voice_active_sessions`
rows where `ended_at IS NULL`), because the rebuild force-recreates the
container and hangs up on whoever is mid-sentence. A skipped tenant is still
running old code, so the run exits non-zero rather than reporting done. When
hand-looping aiflow-render, make that same check yourself.

### Capture-env self-heal

The rsync excludes `.env`, so code-only roll-outs never touched the worker's
environment — when capture moved to a direct Google call, existing boxes were
missing `GOOGLE_API_KEY` (and still carried a dead `MEMORY_CAPTURE_ROUTER_URL`),
so capture silently no-op'd until each box was hand-patched. `UPDATE_WORKER_REMOTE`
now re-derives the **managed** capture vars before recreating the container:

- `GOOGLE_API_KEY` is synced from the authoritative `/opt/rowboat/.env`.
- `MEMORY_CAPTURE_MODEL` is resolved with the same keyless fallback
  `deploy-client.sh` uses (a `gemini-*` tag degrades to the local Ollama tag on a
  keyless host).
- `MEMORY_CAPTURE_ENABLED` / `MEMORY_CAPTURE_GEMINI_BASE_URL` /
  `MEMORY_CAPTURE_TIMEOUT_MS` / `OLLAMA_BASE_URL` are ensured present (explicit
  overrides preserved).
- the dead `MEMORY_CAPTURE_ROUTER_URL` is removed.

Only those keys are touched; every other `.env` line is left as-is. A routine
`update-all-vps` is therefore enough to bring the whole fleet's capture env into
the desired state — no manual SSH.

## Repointing a workflow agent's model

`deploy-client.sh` only seeds the Rowboat workflow on first provision, so when we
change which model an agent runs on, existing tenants keep the old model until
their Mongo workflow is rewritten. `reseed-workflow-agent.ts` does that one-field
patch in place — no container churn, no `.env` rewrite, no memory reseed:

```bash
# Preview: move the SMS Coworker onto a Gemini tag across the whole fleet
tsx debug/reseed-workflow-agent.ts --agent=Coworker \
  --model=gemini-2.5-flash-lite --dry-run

# Apply to a single tenant
tsx debug/reseed-workflow-agent.ts --agent=OwnerCoworker \
  --model=gemini-2.5-flash --business=621a5b0d-...

# Roll an agent back to local Qwen across all tenants, 4 at a time
tsx debug/reseed-workflow-agent.ts --agent=Coworker \
  --model=qwen3:4b-instruct --concurrency=4
```

- **Idempotent** — a project already on the target reports `unchanged`; a project
  missing the named agent reports `missing` and is skipped (the script repoints
  an existing agent, it never creates one).
- **Keyless-safe** — a `gemini-*` target needs `GOOGLE_API_KEY` in
  `/opt/rowboat/.env` (the llm-router 503s gemini-* without one), so on a keyless
  box the target degrades to the box's `OLLAMA_MODEL` and the run warns.
- **Effect timing** — Rowboat reads the patched model for **new** conversations;
  threads already bound to the agent keep the model they were first bound to
  (Rowboat resumes the bound agent/model and ignores `startAgent` on resume).
  Clear the relevant thread table if existing conversations must re-bind.

For the bespoke "also stand up a local fallback twin" case (the PR #111 SMS
spend-cap rollout), see the historical one-off `reseed-sms-workflow.ts`.
