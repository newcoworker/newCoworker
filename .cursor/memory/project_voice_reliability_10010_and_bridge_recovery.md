---
name: voice-reliability-10010-and-bridge-recovery
description: Telnyx 10010 is a permanent bad number; stale bridges auto-recover under a cooldown, and inbound calls forward or go to voicemail
metadata:
  type: project
---

# Voice reliability: dead numbers and a stale bridge (2026-10-16)

Telnyx **10010** (D50, US/CA number with no valid LRN) is permanent. Parse the
full POST /v2/calls body before truncating it to 300 characters, or `code` and
`title` come back null. Flag `contacts.phone_unreachable_at` (not
`do_not_contact`). Originate returns `dialed: false` and
`error: number_not_reachable`, which is **not** retryable. The ledger stays
`blocked` so it does not count as a rung and the occurrence does not dial
again. The flow still continues (`kind: "ok"`, outcome not placed) so a later
route to the team runs. Log and notify at info, phrase "number not reachable".
Do not write `voice_outbound_dial_failed` at level error.

`contacts` is one of the residency moved tables. A new column has to land in
`vps/data-api/schema.sql` in the same PR or the box replay stops. The live
generator cannot see a column that is not applied yet, so add the
`create table` column and the `add column if not exists` line by hand in the
generator's shape.

A stale bridge (health cron, every 5 minutes) does not drop the caller.
Each inbound call re-reads the heartbeat: forward to
`business_telnyx_settings.forward_to_e164`, or reject with USER_BUSY so
carrier voicemail can take it. No reservation on those paths.

A bridge that has never heartbeated is not a stale incident while
`provisioning_jobs.status` is `queued` or `running`. That row is the
orchestrator's own "still provisioning" flag: it stays open until
`orchestrateProvisioning` returns, which is after remote deploy. The
2026-11-12 JBB Healthcare page (`9b72a870-f1a3-4b38-a448-93378da3d952`)
fired at "bridge stale (last: never)" while deploy was still in progress
and the VM was already running. The health cron drops that case before
the `voice_bridge_stale` error log, the ops email, and auto-recovery.
It does not write an outage telemetry row, so the later first heartbeat
does not send a recovery mail. A heartbeat that exists and is older than
300 seconds is still paged during provisioning. After the job is
`succeeded`, `failed`, or missing, a never-heartbeated bridge is paged.
A failed read of `provisioning_jobs` does not suppress: the cron pages.
The admin `POST /api/provisioning` route writes that same signup job
before it runs, and closes over the request's owner email and phone
because those are not job columns. Signup, the watchdog, size migration,
and term renewal already did.

Auto-recovery waits for **2 consecutive** `voice_bridge_stale` rows (about 10
minutes; a prior row within 12 minutes still counts). Then it reads Hostinger
state. The Edge function does not have `HOSTINGER_API_TOKEN` (that secret
lives on the Next.js app), so a direct GET from the cron used to return
`unknown` before any HTTP call and recovery skipped. The cron now asks
`/api/internal/voice-bridge-auto-recover` (`op: read_state`, `start`, or
`restart`) using `AIFLOW_PLATFORM_URL`, then `APP_BASE_URL`, then
`NEXT_PUBLIC_APP_URL`. An empty or unreadable state still acts: SSH restart
the bridge, then POST /restart, then POST /start. `stopped` calls POST /start.
`running` SSHes `docker compose restart voice-bridge`, and POST /restart is
only the fallback. `suspended` is "server powered off" in the alert and is
**not** started. `maintenance` is not a power action and does not burn an
attempt: that state is the only trigger for a pool or purchased failover
(see project_vps_maintenance_failover). A hung or stopped box does not fail
over. Cooldown 30 minutes, max 3 attempts per 24 hours, stored as telemetry
`voice_bridge_auto_recover`. A failed history read does not act, including a
failed read of the cap rows or of `host_metrics`. The unknown
read now records a short reason (`missing_token`, `http_404`,
`transport:...`, `unrecognized:...`). List `status: maintenance` wins over a
detail `state` that still says running.

Do not `restart_vm` when the box has stopped reporting. No `host_metrics`
row, an unparseable time, or silence longer than 20 minutes is `host_dark`
(lookback 3 hours). Twenty minutes is past the 15 minute snapshot interval,
so a quiet box is not dark, and a normal 15 minute gap is not a return.
A gap longer than 20 minutes, then a contiguous cluster younger than 12
minutes, is `host_grace`: wait. Exactly 20 minutes of silence is still ok,
and a cluster that has been back for exactly 12 minutes is ok. A Hostinger
`stopped` VM is still started even when it is
dark. Those two gates return before the attempt is claimed, so they do not
email. A Hostinger HTTP 403 is `hostinger_busy`: the email says deferred,
the claim is updated to `cap: "no"` so it does not burn the daily cap, and
the row still cools down for 30 minutes. A bridge restart whose body is an HTML `http_502` (a platform error page,
not our JSON 502 for a real SSH failure) does not call Hostinger restart,
`ok` is false, and the email says failed even if some other flag said ok.
Our route's JSON 502 still falls through to the VM restart. A Hostinger
403 on the fallback start is `hostinger_busy` as well, so it does not burn
the daily cap. The owner email still
goes out on every real attempt, including deferred and 502.
Every attempt emails the platform owner, separate from the per-outage
health mail (one alert per silent heartbeat, a reminder at
VOICE_HEALTH_ALERT_THROTTLE_MINUTES, and one recovered mail when the
heartbeat returns). The attempt row is claimed with `telemetryRecordOrThrow` BEFORE the
Hostinger or SSH call. A failed claim skips the action. `telemetryRecord`
swallows RPC errors, and using it here would drop the cooldown and let the
next check act again. Write the new stale log **after** planning so this run
is not one of its own prior checks.

The GET sometimes wraps the VM in `{ data }` with no `meta`. Read `state`
from that object, the same way `HostingerClient.request` does. A body that
also has `meta` is a list, so leave it alone (power stays unknown). The
attempt history query filters `payload->>business_id` for this tenant
before `limit(500)`. A fleet-wide newest-500 window lets other tenants
push this tenant's cooldown rows out, and the cap then does not apply.

A bridge-down transfer that Telnyx refuses speaks the apology and then
waits `forwardFailedHangupDelayMs` (7000ms, or `VOICE_SAFE_MODE_TRANSFER_DELAY_MS`)
before hangup. Speak returns when TTS is queued. Hanging up immediately
cuts the caller off. The safe-mode failure path uses the same helper.

Docker is `systemctl enable`d in `deploy-client.sh`. The bridge compose
service is `restart: unless-stopped`. That brings containers back after a
reboot. It does not power a Hostinger VM on. Only the health cron's start
call does that, under the guards above.
