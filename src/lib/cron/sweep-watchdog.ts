import {
  formatOwnerFallbackReasons,
  OWNER_FALLBACK_PAGE_AT,
  OWNER_FALLBACK_ROW_CAP,
  tallyOwnerFallbacks,
  type OwnerFallbackRow
} from "@/lib/cron/owner-operator-fallback";
import {
  HOSTINGER_FLAKE_WINDOW_MINUTES,
  isHostingerListFlakeMessage
} from "@/lib/hostinger/flake";
import { SWEEP_RUN_STARTED_MESSAGE } from "@/lib/cron/sweep-run";

/**
 * The cron sweep watchdog: decides whether the fleet is healthy, and says
 * what to do about it when it is not.
 *
 * This is the reader half of the ledger written by src/lib/cron/sweep-run.ts.
 * It needs BOTH sources, because neither is sufficient alone:
 *
 *  - public.cron_sweep_runs answers "did it finish, and what went wrong
 *    inside it". A sweep writes its own row, so this is the only place the
 *    silent-200 case (HTTP 200 with a populated errors[] array) is visible.
 *  - net._http_response answers "what happened at the HTTP layer". A sweep
 *    killed by a timeout leaves only its start row behind (ok=false, the
 *    "no finish recorded" error), never a finish row, so the ledger can say
 *    it started but not how it ended; the HTTP layer is still the witness
 *    for the kill itself. Read through the cron_http_failures RPC, since the
 *    net schema is not exposed to PostgREST.
 *
 * Everything in this module is pure. The route does the IO and hands the
 * rows in, so the whole decision surface is testable without a database.
 */

/**
 * Slow thresholds for the sweeps that are ALLOWED to outrun the Edge ceiling.
 *
 * Keyed by the route's declared `maxDuration` in seconds, and set to 80% of
 * it, so the warning still arrives with a fifth of the budget left.
 *
 * tests/cron-sweep-watchdog.test.ts checks every override against the
 * `maxDuration` its route actually declares, so lowering a route's budget
 * without revisiting the threshold fails the build rather than muting it.
 */
const LONG_RUN_SLOW_MS: Record<300 | 1800, number> = {
  300: 240_000,
  1800: 1_440_000
};

/**
 * How long each sweep may go without finishing before absence means outage.
 *
 * Derived from the live cron schedules with deliberate slack (roughly 3x an
 * every-minute job's period, ~1h on the 5-minute jobs, and just over a full
 * period for the daily and weekly ones) so a single skipped or slow run is
 * not an alert. The point is to catch a sweep that has STOPPED, not one that
 * hiccuped.
 *
 * The key set is asserted against the discovered pass-through fleet in
 * tests/cron-sweep-watchdog.test.ts, so a new cron job cannot land without
 * someone stating its cadence here.
 */
export const SWEEP_EXPECTATIONS: Record<
  string,
  { maxGapMinutes: number; schedule: string; slowMs?: number }
> = {
  // Every minute.
  "admin-ops-stall-sweep": { maxGapMinutes: 15, schedule: "* * * * *" },
  "email-campaign-sweep": { maxGapMinutes: 15, schedule: "* * * * *" },
  "messenger-worker": { maxGapMinutes: 15, schedule: "* * * * *", slowMs: LONG_RUN_SLOW_MS[300] },
  "meta-capi-drain": { maxGapMinutes: 15, schedule: "* * * * *" },
  "meta-leadgen-drain": { maxGapMinutes: 15, schedule: "* * * * *" },
  "coworker-worker": { maxGapMinutes: 15, schedule: "* * * * *", slowMs: LONG_RUN_SLOW_MS[300] },
  // residency-replay is deliberately absent: 20260812000200 unscheduled the
  // job while zero tenants use residency, so "no run recorded" is its
  // designed state, not an outage. The migration that re-schedules it will
  // trip the exact-match fleet test and force the entry back here.
  "social-post-sweep": { maxGapMinutes: 15, schedule: "* * * * *" },
  "usage-pack-auto-reload-sweep": { maxGapMinutes: 15, schedule: "* * * * * (+ :07,:22,:37,:52)" },
  // Every two minutes.
  "vps-worker-fallback-sweep": { maxGapMinutes: 15, schedule: "*/2 * * * *" },
  // Every five minutes.
  "aiflow-queue-health": { maxGapMinutes: 60, schedule: "*/5 * * * *" },
  "blog-publish-sweep": { maxGapMinutes: 60, schedule: "*/5 * * * *" },
  "outreach-sweep": { maxGapMinutes: 60, schedule: "*/5 * * * *" },
  "provisioning-retry": {
    maxGapMinutes: 60,
    schedule: "*/5 * * * *",
    slowMs: LONG_RUN_SLOW_MS[1800]
  },
  "tendlc-attach-retry": { maxGapMinutes: 60, schedule: "*/5 * * * *" },
  // Every ten minutes. The 20 minute grace lives in the sweep, so a due
  // booking is marked within about half an hour of its scheduled end.
  "booking-attendance-backstop": { maxGapMinutes: 45, schedule: "*/10 * * * *" },
  // Every fifteen minutes. Setmore's own feed can lag much longer than this.
  "setmore-ical-sweep": { maxGapMinutes: 60, schedule: "*/15 * * * *" },
  "portal-update-sweep": { maxGapMinutes: 60, schedule: "*/15 * * * *" },
  // Daily at 13:25 UTC, before the workday's first portal leads.
  "portal-drift-sweep": { maxGapMinutes: 1500, schedule: "25 13 * * *" },
  // Hourly.
  "aiflow-library-refresh": { maxGapMinutes: 150, schedule: "7 * * * *" },
  "square-payments-sync": { maxGapMinutes: 150, schedule: "17 * * * *" },
  // Daily.
  "abandoned-signup-sweep": { maxGapMinutes: 1500, schedule: "23 5 * * *" },
  "analytics-snapshot-sweep": { maxGapMinutes: 1500, schedule: "50 2 * * *" },
  "channel-liveness-sweep": { maxGapMinutes: 1500, schedule: "41 6 * * *" },
  "contract-term-nudge-sweep": { maxGapMinutes: 1500, schedule: "25 15 * * *" },
  "cron-sweep-watchdog": { maxGapMinutes: 1500, schedule: "30 3 * * *" },
  "data-retention-sweep": { maxGapMinutes: 1500, schedule: "35 1 * * *" },
  "document-expiration-sweep": { maxGapMinutes: 1500, schedule: "5 2 * * *" },
  // Daily at 15:00 UTC (08:00 Phoenix), so the owner alert lands in business hours.
  "knowledge-contradiction-sweep": { maxGapMinutes: 1500, schedule: "0 15 * * *" },
  // Sends only from the 3rd of the month; the daily tick is the retry.
  "monthly-growth-sweep": { maxGapMinutes: 1500, schedule: "20 16 * * *" },
  "monthly-intro-nudge-sweep": { maxGapMinutes: 1500, schedule: "15 15 * * *" },
  "priority-support-nudge-sweep": { maxGapMinutes: 1500, schedule: "35 15 * * *" },
  "platform-cost-sync": {
    maxGapMinutes: 1500,
    schedule: "10 11 * * *",
    slowMs: LONG_RUN_SLOW_MS[300]
  },
  "segment-action-sweep": { maxGapMinutes: 1500, schedule: "10 9 * * *" },
  "subscription-grace-sweep": { maxGapMinutes: 1500, schedule: "15 0 * * *" },
  "vps-billing-posture": {
    maxGapMinutes: 1500,
    schedule: "0 13 * * *",
    slowMs: LONG_RUN_SLOW_MS[300]
  },
  "vps-box-history": { maxGapMinutes: 20, schedule: "*/5 * * * *" },
  "vps-contract-upgrade-sweep": {
    maxGapMinutes: 1500,
    schedule: "30 10 * * *",
    slowMs: LONG_RUN_SLOW_MS[1800]
  },
  "vps-orphan-sweep": { maxGapMinutes: 1500, schedule: "0 12 * * *" },
  "vps-term-renewal-sweep": {
    maxGapMinutes: 1500,
    schedule: "0 11 * * *",
    slowMs: LONG_RUN_SLOW_MS[1800]
  },
  // Weekly (Mondays).
  "blog-weekly-digest": { maxGapMinutes: 10_200, schedule: "0 15 * * 1" }
};

/**
 * Supabase 504s an Edge function that has not answered in 150s, and every
 * cron bridge awaits its route, so no chain can outlast this. Alerting at
 * 120s means the operator hears about a sweep APPROACHING the ceiling
 * rather than after it starts losing its result.
 *
 * Measured headroom on 2026-08-08: analytics-snapshot-sweep, the only one of
 * the overnight four whose cost scales with tenant count, took 2,853ms for 8
 * businesses (~356ms each). Linear scaling puts it at this threshold around
 * 335 businesses and at the hard ceiling around 420.
 *
 * This is the DEFAULT, not the universal rule: a sweep carrying its own
 * `slowMs` is judged against that instead. See {@link sweepSlowMs}.
 */
export const SWEEP_SLOW_MS = 120_000;
export const EDGE_REQUEST_CEILING_MS = 150_000;

/**
 * The duration past which a sweep's run is worth a sentence.
 *
 * The default 120s line means "you are about to lose the Edge result". That
 * warning is empty for the seven sweeps whose route deliberately declares
 * more time than the chain can hand it (see KNOWN_ABOVE_EDGE_CEILING in
 * tests/cron-timeout-parity.test.ts): they lose the Edge result on every run
 * that does real work, knowingly, and Vercel finishes the job in the
 * background regardless.
 *
 * vps-term-renewal-sweep is the case that proved it. On 2026-08-30 it ran for
 * 552s and paged SLOW, and the run had SUCCEEDED: it bought a term-priced box
 * and migrated a tenant onto it, which takes 10 to 30 minutes by nature. The
 * finding's own advice ("shrink the per-run batch") was unfollowable, because
 * that sweep already migrates at most one tenant per run. A nightly page
 * nobody can act on is how an alert channel dies.
 *
 * For those sweeps the real cliff is their own `maxDuration`: past it Vercel
 * truncates the run, and a migration cut off mid-cutover is the exact failure
 * the whole path is built to avoid.
 *
 * Deliberately NOT exported: `evaluateSweepHealth` below is the only caller,
 * and the dead-export ratchet is right that an export only tests reach is
 * dead code wearing coverage. The tests read `SWEEP_EXPECTATIONS[...].slowMs`
 * directly, which is the same data this reads.
 */
function sweepSlowMs(sweep: string): number {
  return SWEEP_EXPECTATIONS[sweep]?.slowMs ?? SWEEP_SLOW_MS;
}

/**
 * The watchdog does not report ITSELF as missing. It obviously ran: it is the
 * thing doing the reporting. Its own row is still written and still checked
 * for failure and duration, but absence is a claim only something outside it
 * could make.
 */
export const WATCHDOG_SWEEP = "cron-sweep-watchdog";

export type SweepRunRow = {
  sweep: string;
  finished_at: string;
  duration_ms: number;
  ok: boolean;
  error_count: number;
  errors: string[];
};

export type HttpFailureRow = {
  id: number;
  status_code: number | null;
  timed_out: boolean | null;
  error_msg: string | null;
  created: string;
};

export type FindingKind =
  | "missing"
  | "failed"
  | "errors"
  | "hostinger_flake"
  | "degraded"
  | "slow"
  | "burst"
  | "http"
  | "fallback";

/**
 * The pager contract for the HTTP layer. Six solo anomalies between Aug 6
 * and Aug 20 were each verified harmless by hand: every real victim already
 * pages through the ledger (a crashed run as "failed", a stopped schedule as
 * "missing" once its gap passes), so a lone timeout or transport error is
 * counted and suppressed. A BURST pages: three anomalies inside one hour, or
 * five anywhere in the ~6h retention window, is the "two in a row is a
 * pattern" prose finally enforced with numbers, and catches infra decay that
 * has not yet cost a recorded run.
 */
export const HTTP_BURST_WINDOW_MS = 3_600_000;
export const HTTP_BURST_IN_WINDOW = 3;
export const HTTP_BURST_TOTAL = 5;

export type Finding = {
  kind: FindingKind;
  /** Sweep name, or "(fleet)" for HTTP-layer failures that carry no job. */
  sweep: string;
  /** One-line statement of what is wrong. */
  detail: string;
  /** What the operator should actually do about it. */
  action: string;
};

export type WatchdogInput = {
  /** Every cron_sweep_runs row in the lookback window. */
  runs: SweepRunRow[];
  /** net._http_response failures from the RPC. */
  httpFailures: HttpFailureRow[];
  /**
   * Set when the cron_http_failures RPC could not be read, which leaves this
   * run blind to the entire timeout class.
   *
   * Reported as its own finding rather than folded into the run's errors[]:
   * the recorder reads errors[] as per-tenant work failures, so encoding an
   * infrastructure problem there would make the NEXT run classify it as a
   * silent-200 and print per-tenant remediation for a missing grant.
   */
  httpReadError: string | null;
  /**
   * Oldest finished_at anywhere in cron_sweep_runs. A sweep can only be
   * called missing once we have been recording for longer than its own
   * max gap, otherwise every sweep looks missing on the day this ships and
   * again after any prune that empties the table.
   */
  ledgerOldestAt: string | null;
  /**
   * The sweeps YESTERDAY's watchdog run saw as missing (its own summary row
   * carries them), or null when yesterday cannot be read. Enables the
   * new-sweep first-night grace: a sweep with no row at all is logged rather
   * than paged the first night, and pages the second. Null FAILS OPEN to "no
   * grace": muting a sweep whose recording never worked is the worse error.
   */
  previouslyMissing: string[] | null;
  /**
   * `sms_owner_operator_fallback` telemetry in the window, or [] when the
   * read failed or returned nothing.
   *
   * Not a sweep, and deliberately checked here anyway: this watchdog is the
   * one thing that already runs daily, reads a ledger and mails an operator,
   * so a second scheduled job to ask one question would be a second thing to
   * keep alive. The signal is the same shape as the rest of this file, a
   * count that should be zero and is worth a sentence when it is not.
   */
  ownerFallbacks: OwnerFallbackRow[];
  /**
   * True when the fallback read hit OWNER_FALLBACK_ROW_CAP, so the counts
   * are a floor rather than a total. Said out loud in the finding instead of
   * quietly under-reporting.
   */
  ownerFallbacksTruncated: boolean;
  /** Window the fallback rows were read over, for the finding's wording. */
  ownerFallbackWindowMinutes: number;
  /** Evaluation time, injected so the decision stays pure. */
  now: number;
};

export type WatchdogResult = {
  findings: Finding[];
  /** Sweeps that reported in and looked fine, for the "all clear" line. */
  healthy: string[];
  checked: number;
  /** First-night absentees, logged rather than paged. */
  graced: string[];
  /** Lone HTTP anomalies counted but below the burst bar. */
  suppressedHttp: number;
  /**
   * First-day Hostinger catalog/billing-list crashes held off the pager.
   * A repeat inside 48h pages as `hostinger_flake`, not `failed`.
   */
  suppressedHostingerFlakes: number;
  /**
   * Every sweep this run saw as missing, paged AND graced, for the run's own
   * summary row: tomorrow's watchdog reads it back as previouslyMissing.
   */
  missingSweeps: string[];
};

function minutesAgo(iso: string, now: number): number {
  return (now - Date.parse(iso)) / 60_000;
}

/**
 * True when a ledger row is the placeholder a run writes at entry, not a
 * finished run: ok=false, zero duration, and the single "no finish
 * recorded" error. The run is either still going or was killed before the
 * finish write; either way its outcome is unknown, so it must never read
 * as a crash. A killed run surfaces as "missing" once the row ages past
 * the sweep's gap, the same verdict a run that left no row at all gets.
 * (Without this, the watchdog flags its own in-progress run every night:
 * its start row is the latest row for its own sweep while it reads.)
 */
function isSweepRunStartRow(run: SweepRunRow): boolean {
  return (
    run.duration_ms === 0 &&
    run.errors.length === 1 &&
    run.errors[0] === SWEEP_RUN_STARTED_MESSAGE
  );
}

function isHostingerFlakeRun(run: SweepRunRow): boolean {
  return run.errors.length > 0 && run.errors.every((line) => isHostingerListFlakeMessage(line));
}

function priorHostingerFlakeCrash(
  runs: SweepRunRow[],
  sweep: string,
  latestFinishedAt: string
): SweepRunRow | undefined {
  let best: SweepRunRow | undefined;
  let bestTs = Number.NEGATIVE_INFINITY;
  const latestTs = Date.parse(latestFinishedAt);
  for (const row of runs) {
    if (row.sweep !== sweep || row.ok || !isHostingerFlakeRun(row)) continue;
    const ts = Date.parse(row.finished_at);
    if (!(ts < latestTs) || ts < bestTs) continue;
    best = row;
    bestTs = ts;
  }
  return best;
}

function withinHostingerFlakeWindow(earlierIso: string, laterIso: string): boolean {
  return Date.parse(laterIso) - Date.parse(earlierIso) <= HOSTINGER_FLAKE_WINDOW_MINUTES * 60_000;
}

const HOSTINGER_FLAKE_ACTION =
  "Hostinger timed out or dropped the network two days running. The sweep could not load the catalog or billing list, so it did not touch any box and did not start a purchase. Check Hostinger status; the next run retries on its own.";

function hostingerFlakeFinding(sweep: string, detail: string): Finding {
  return { kind: "hostinger_flake", sweep, detail, action: HOSTINGER_FLAKE_ACTION };
}

/**
 * Newest not-ok run for one sweep that is still inside its gap, excluding
 * the latest row, Hostinger list flakes, and run-start placeholders (a
 * start row is an unfinished run, not a crash: without the exclusion, a
 * killed attempt followed by a healthy tick would read as a crash).
 *
 * usage-pack-auto-reload-sweep is two cron jobs under one name. The fast
 * job clears `needs_check_at` before it works, so the minute after a throw
 * often records ok with an empty queue. Judging only the latest row then
 * calls the sweep healthy while the tenant is still broken. A crash inside
 * the gap still counts.
 */
function recentSharedSweepCrash(
  runs: SweepRunRow[],
  sweep: string,
  latestFinishedAt: string,
  maxGapMinutes: number
): SweepRunRow | undefined {
  const latestTs = Date.parse(latestFinishedAt);
  const floor = latestTs - maxGapMinutes * 60_000;
  let best: SweepRunRow | undefined;
  let bestTs = Number.NEGATIVE_INFINITY;
  for (const row of runs) {
    if (
      row.sweep !== sweep ||
      row.ok ||
      isHostingerFlakeRun(row) ||
      isSweepRunStartRow(row)
    )
      continue;
    const ts = Date.parse(row.finished_at);
    if (!(ts < latestTs) || ts < floor || ts < bestTs) continue;
    best = row;
    bestTs = ts;
  }
  return best;
}

/** Latest run per sweep, by finished_at. */
export function latestRuns(runs: SweepRunRow[]): Map<string, SweepRunRow> {
  const out = new Map<string, SweepRunRow>();
  for (const run of runs) {
    const prev = out.get(run.sweep);
    if (!prev || Date.parse(run.finished_at) > Date.parse(prev.finished_at)) {
      out.set(run.sweep, run);
    }
  }
  return out;
}

/**
 * Decide the health of the fleet.
 *
 * Findings are ordered by how badly the operator needs them: a sweep that
 * stopped entirely, then one that crashed, then one failing per tenant, then
 * a Hostinger catalog/list flake that has now repeated, then one drifting
 * toward the timeout ceiling, then raw HTTP failures.
 */
export function evaluateSweepHealth(input: WatchdogInput): WatchdogResult {
  const latest = latestRuns(input.runs);
  const missing: Finding[] = [];
  const graced: string[] = [];
  const missingSweeps: string[] = [];
  const failed: Finding[] = [];
  const withErrors: Finding[] = [];
  const hostingerFlake: Finding[] = [];
  const slow: Finding[] = [];
  const healthy: string[] = [];
  let suppressedHostingerFlakes = 0;

  const ledgerAgeMinutes =
    input.ledgerOldestAt === null ? 0 : minutesAgo(input.ledgerOldestAt, input.now);

  for (const [sweep, { maxGapMinutes, schedule }] of Object.entries(SWEEP_EXPECTATIONS)) {
    const run = latest.get(sweep);

    if (!run) {
      if (sweep === WATCHDOG_SWEEP) continue;
      // Not enough recorded history to distinguish "stopped" from "we only
      // started watching an hour ago". Still remembered as missing: a night
      // that never evaluated a sweep must not hand tomorrow positive-looking
      // evidence it was fine, or the night after a ledger prune would grace
      // (mute) a sweep that has been dead all along.
      if (ledgerAgeMinutes < maxGapMinutes) {
        missingSweeps.push(sweep);
        continue;
      }
      // First-night grace for a sweep with no row at all: a new daily sweep
      // merged after its UTC slot cannot have run yet. Grace requires
      // POSITIVE evidence it was not missing yesterday; an unreadable
      // yesterday gives no grace.
      if (input.previouslyMissing !== null && !input.previouslyMissing.includes(sweep)) {
        graced.push(sweep);
        missingSweeps.push(sweep);
        continue;
      }
      missingSweeps.push(sweep);
      missing.push({
        kind: "missing",
        sweep,
        detail: `no run recorded in the last ${maxGapMinutes} minutes (schedule ${schedule})`,
        action:
          `Check the live cron row first: \`tsx debug/read-cron-jobs.ts\` reports an INACTIVE or ` +
          `missing job as drift. If the job is live, the chain is failing before the route: read ` +
          `\`tsx debug/cron-http-stats.ts\` within 6h of the missed run for the HTTP-layer reason.`
      });
      continue;
    }

    const age = minutesAgo(run.finished_at, input.now);
    if (age > maxGapMinutes && sweep !== WATCHDOG_SWEEP) {
      missingSweeps.push(sweep);
      missing.push({
        kind: "missing",
        sweep,
        detail: `last finished ${Math.round(age)} minutes ago, expected every ${maxGapMinutes} (schedule ${schedule})`,
        action:
          `The sweep ran before and has stopped. \`tsx debug/read-cron-jobs.ts\` for the live job ` +
          `row, then \`tsx debug/cron-http-stats.ts\` for what the last attempts did.`
      });
      continue;
    }

    let flagged = false;
    if (!run.ok) {
      if (isSweepRunStartRow(run)) {
        // The sweep started but has not finished: this row is the entry
        // placeholder, not a crash. No finding; flagged stays false, so the
        // sweep reads healthy until tomorrow's run sees its finish row (or
        // the same row stale enough for the age check above to page it as
        // missing). The watchdog's own start row is the latest row for its
        // own sweep on every run, so without this it would email about
        // itself every night.
      } else if (isHostingerFlakeRun(run)) {
        const prior = priorHostingerFlakeCrash(input.runs, sweep, run.finished_at);
        if (prior && withinHostingerFlakeWindow(prior.finished_at, run.finished_at)) {
          hostingerFlake.push(
            hostingerFlakeFinding(
              sweep,
              `last run threw a Hostinger timeout or network drop: ${run.errors[0]}`
            )
          );
        } else {
          suppressedHostingerFlakes += 1;
        }
        // The clock is the Hostinger timeout, not a hang. Do not also page SLOW,
        // and do not call this healthy: there is nothing a human here can flip.
        continue;
      } else {
        flagged = true;
        failed.push({
          kind: "failed",
          sweep,
          detail: `last run threw: ${run.errors[0] ?? "no error recorded"}`,
          action:
            `The sweep crashed rather than completing. Read the Vercel logs for ` +
            `/api/internal/${sweep} around ${run.finished_at}; the row's errors column carries the ` +
            `thrown message.`
        });
      }
    } else if (run.error_count > 0 && isHostingerFlakeRun(run)) {
      // Repeat list flake: the sweep finished ok:true and the route copied
      // the line into failures[] after recordFailure returned error. Not a
      // crash, and not a per-tenant failure.
      flagged = true;
      hostingerFlake.push(
        hostingerFlakeFinding(
          sweep,
          `last run answered ok but Hostinger list failed: ${run.errors.slice(0, 3).join("; ")}`
        )
      );
    } else if (run.error_count > 0) {
      flagged = true;
      withErrors.push({
        kind: "errors",
        sweep,
        detail: `last run answered ok but reported ${run.error_count} error(s): ${run.errors.slice(0, 3).join("; ")}`,
        action:
          `This is the silent-200 case: the sweep completed and part of its work failed, so no ` +
          `HTTP-layer tool will show it. The errors are usually per tenant. Fix the underlying ` +
          `cause; the next run converges since every sweep here is idempotent.`
      });
    } else if (sweep === "usage-pack-auto-reload-sweep") {
      // Only this sweep has two schedules on one name. A later empty fast
      // tick must not clear a crash that is still inside the gap.
      const crash = recentSharedSweepCrash(input.runs, sweep, run.finished_at, maxGapMinutes);
      if (crash) {
        flagged = true;
        failed.push({
          kind: "failed",
          sweep,
          detail:
            `a run in the last ${maxGapMinutes} minutes threw, then a later tick completed: ` +
            `${crash.errors[0] ?? "no error recorded"}`,
          action:
            `Flagged and full scans share this sweep name. The fast scan clears its queue ` +
            `before it works, so the next minute can record ok while the tenant that threw ` +
            `is still broken. Read cron_sweep_runs for usage-pack-auto-reload-sweep around ` +
            `${crash.finished_at}; the row's errors column carries the thrown message.`
        });
      }
    }

    const slowMs = sweepSlowMs(sweep);
    if (run.duration_ms > slowMs) {
      flagged = true;
      // Two different alarms wearing one name. The default line means the
      // Edge result is about to be lost; the raised line means Vercel is
      // about to truncate the run itself. Only the second is worth quoting
      // the Edge ceiling at, and only the first can be fixed by batching.
      const overDefault = slowMs === SWEEP_SLOW_MS;
      slow.push({
        kind: "slow",
        sweep,
        detail: `last run took ${(run.duration_ms / 1000).toFixed(1)}s, past the ${slowMs / 1000}s warning line`,
        action: overDefault
          ? `Supabase 504s the Edge bridge at ${EDGE_REQUEST_CEILING_MS / 1000}s and the result is ` +
            `lost (the work still finishes on Vercel). Either shrink the per-run batch or move the ` +
            `sweep to a dispatcher that claims rows, as the ai-flow and sms-inbound workers do.`
          : `This sweep is allowed to outrun the Edge ceiling, so the 504 is expected and the work ` +
            `still finishes on Vercel. What this line means is that it is closing on its OWN ` +
            `maxDuration, past which Vercel truncates the run mid-flight. Read the Vercel logs for ` +
            `/api/internal/${sweep} around ${run.finished_at} for what took the time, then either ` +
            `raise maxDuration or split the work.`
      });
    }

    if (!flagged) healthy.push(sweep);
  }

  const degraded: Finding[] =
    input.httpReadError === null
      ? []
      : [
          {
            kind: "degraded" as const,
            sweep: WATCHDOG_SWEEP,
            detail: `could not read net._http_response: ${input.httpReadError}`,
            action:
              `This run checked the sweep ledger but NOT the HTTP layer, so timeouts and transport ` +
              `errors went unexamined. The reader is the cron_http_failures(integer) RPC: confirm its ` +
              `migration applied and that service_role still has EXECUTE on it. Everything else in ` +
              `this email is still accurate, just incomplete.`
          }
        ];

  // HTTP anomalies page only as a burst; see HTTP_BURST_* above.
  const anomalyLine = (row: HttpFailureRow) =>
    `${row.created}: status ${row.status_code ?? "none"}` +
    `${row.timed_out ? ", TIMED OUT" : ""}` +
    `${row.error_msg ? `, ${row.error_msg}` : ""}`;
  const times = input.httpFailures
    .map((row) => Date.parse(row.created))
    .sort((a, b) => a - b);
  const denseHour = times.some(
    (t, i) =>
      i + HTTP_BURST_IN_WINDOW - 1 < times.length &&
      times[i + HTTP_BURST_IN_WINDOW - 1] - t <= HTTP_BURST_WINDOW_MS
  );
  const isBurst = input.httpFailures.length >= HTTP_BURST_TOTAL || denseHour;
  const burst: Finding[] = isBurst
    ? [
        {
          kind: "burst" as const,
          sweep: "(fleet)",
          detail:
            `${input.httpFailures.length} anomalies in the HTTP window, past the ` +
            `${HTTP_BURST_IN_WINDOW}-per-hour / ${HTTP_BURST_TOTAL}-per-window pager bar:\n` +
            input.httpFailures.map((row) => `      ${anomalyLine(row)}`).join("\n"),
          action:
            `No recorded sweep has failed yet (that would page on its own), so this is infra ` +
            `degradation in the pg_net worker or the network path: DNS hangs and instant bridge ` +
            `failures clustering instead of arriving as the usual isolated one-offs. Read ` +
            `\`tsx debug/cron-http-stats.ts\` while the rows are inside the ~6h retention, and if ` +
            `the cluster is DNS, raise it with Supabase; nothing in this repo resolves names.`
        }
      ]
    : [];
  const suppressedHttp = isBurst ? 0 : input.httpFailures.length;

  // Owner turns that fell off the platform engine onto the box. Only the
  // `failed` group pages: a config reason means the path was never attempted
  // on this deployment, and `over_cap` is the spend cap working. Both still
  // get counted into the detail line, because "10 over_cap" is worth reading
  // even though it is not an alarm.
  const tally = tallyOwnerFallbacks(input.ownerFallbacks);
  const failedFallbacks = tally.byKind.failed;
  const fallbackHours = Math.round(input.ownerFallbackWindowMinutes / 60);
  const fallback: Finding[] =
    failedFallbacks >= OWNER_FALLBACK_PAGE_AT
      ? [
          {
            kind: "fallback" as const,
            sweep: "(owner sms)",
            detail:
              `${failedFallbacks} owner turn(s) fell back off the platform engine in the last ` +
              `${fallbackHours}h, past the ${OWNER_FALLBACK_PAGE_AT} bar` +
              `${input.ownerFallbacksTruncated ? ` (read capped at ${OWNER_FALLBACK_ROW_CAP} rows, so this is a floor)` : ""}: ` +
              formatOwnerFallbackReasons(tally) +
              (tally.failedBusinesses.length > 0
                ? `\n      affected: ${tally.failedBusinesses.join(", ")}`
                : ""),
            action:
              `Those owners were answered by the Rowboat staff persona on their box. That persona ` +
              `is told to say it passed the request on, and it cannot claim a change was made, ` +
              `saved, set, or recorded. The text is queued for the next platform turn and an ` +
              `owner alert is filed, so the request is not lost. Read ` +
              `\`npx tsx debug/owner-operator-fallback-report.ts --days 7\` for the breakdown. ` +
              `http_error and request_failed point at /api/internal/owner-sms-turn or the 75s ` +
              `worker abort, but a slow turn is accepted before that abort and finished on the ` +
              `platform. bad_payload means it answered 200 with no usable reply, and an empty ` +
              `reply is retried once before that. A sustained rate here is still the trigger to ` +
              `revisit giving the box worker its own flow-edit path.`
          }
        ]
      : [];

  return {
    findings: [
      ...missing,
      ...failed,
      ...withErrors,
      ...hostingerFlake,
      ...degraded,
      ...slow,
      ...burst,
      ...fallback
    ],
    healthy: healthy.sort(),
    checked: Object.keys(SWEEP_EXPECTATIONS).length,
    graced: graced.sort(),
    suppressedHttp,
    suppressedHostingerFlakes,
    missingSweeps: missingSweeps.sort()
  };
}
