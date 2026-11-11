---
name: project-hostinger-list-flake-is-not-action-required
description: "A Hostinger catalog or billing-list timeout, and a billing-posture VM lookup timeout or HTTP 5xx, is a flake. First day is warn. A repeat in 48h may page. A VM lookup failure is never framed as boxes at risk of lapsing."
metadata:
  node_type: memory
  type: project
  originSessionId: hostinger-flake-warn-until-repeat
  modified: 2026-11-11T18:00:00.000Z
---

Sep 11 2026, 10:30 UTC: `vps-contract-upgrade-sweep` spent 30,010ms on
`listCatalog("VPS")`, Hostinger timed out at the 30s client default, the
opening `Promise.all` threw, `handleRouteError` collapsed it to
`An unexpected error occurred`, the ledger wrote `ok=false`, and the 03:30
UTC watchdog mailed `[ops] ACTION REQUIRED: 1 cron sweep problem(s), including
a crashed sweep`. No box was touched. No purchase started. Amy Laidlaw was
`skipped_not_due` until 2028-07-14. Same rule as PR #1771 (billing-posture VM
lookup) and the System Errors card: first flake is a warn, page only if it
repeats inside 48h, and never as CRASHED.

The opening catalog + billing-list pair is now `loadHostingerListsForSweep`:
one retry, then `ok:true` with `hostingerUnavailable` instead of a throw. The
route runs `applyHostingerListFlakePaging` through `recordFailure` (48h
window, per-sweep event so 10:30 and 11:00 do not escalate each other).
First day stays out of `failures[]`. A repeat lands in `failures[]` so the
watchdog sees `hostinger_flake`, whose subject is `[ops] Cron sweep watchdog:
N finding(s)`, not ACTION REQUIRED.

Leftover `ok=false` rows whose error is a catalog or billing-list timeout
(not a purchase, snapshot, or auto-renewal timeout): first day suppressed
(`suppressedHostingerFlakes`), second consecutive in 48h pages
`hostinger_flake`. A TypeError, purchase timeout, or other real crash
still pages `failed` immediately.

`handleRouteError` keeps the real Hostinger flake message on the 500 so a
throw that still escapes is identifiable in `cron_sweep_runs.errors`. Other
500s stay generic.

Do nothing to Hostinger/hPanel for a mail that was this flake. The next
scheduled 10:30 UTC run is the empirical test: Amy `skipped_not_due` again
means one-off; another flake is day 2.

Nov 11 2026, 13:00 UTC (6:00 AM America/Phoenix): the daily billing-posture
mail subject was `[ops] ACTION REQUIRED: 6 VPS billing posture finding(s),
live boxes at risk of lapsing`. All six findings were `tenant_vm_unreachable`
with `VM lookup failed: Hostinger API HTTP 500: [VPS:9999] Request failed`.
Stored billing from earlier that morning had every assigned tenant VM active
with auto-renew on, and the boxes were healthy later that morning. No box
was at risk of deletion.

`isHostingerFlakeMessage` matches timeouts and network errors only. HTTP 5xx
did not match, so the 500 was not a transient finding. `isLapseRiskFinding`
treated every non-advisory kind, including `tenant_vm_unreachable`, as lapse
risk. That is why a Hostinger 500 became the lapse subject.

Durable rule, same 48h `recordFailure` window as the timeout flake (event
`vps_billing_posture_vm_unreachable`): a Hostinger HTTP 5xx on VM lookup is
a flake. First day is a warn and does not email. A repeat inside 48h may
email ACTION REQUIRED. The subject and body must not say "live boxes at
risk of lapsing" for any `tenant_vm_unreachable` finding (5xx, timeout,
network error, 404, or any other lookup failure), even when the repeat
makes it actionable. That phrase is only for a real auto-renew,
paid-through, or deletion finding.

Do not fold HTTP 5xx into `isHostingerFlakeMessage`. That matcher also gates
catalog/list retry and the term-renewal VM GET retry, which still does not
retry HTTP 500. Billing posture uses `isHostingerLookupFlakeMessage`.

Do nothing to Hostinger or hPanel for a mail that was this 500.
