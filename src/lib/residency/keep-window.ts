/**
 * The floor under a residency purge, and the cron precondition under a mode
 * flip. Two invariants the runbook stated in prose and nothing enforced.
 *
 * THE KEEP-HOURS FLOOR. `residency_purge_business(p_business, p_keep_hours)`
 * deletes history older than the cutoff from the 8 purged tables. The engine
 * reads several of those tables over FIXED recency windows, and the widest
 * of them is exactly the purge default of 72h, leaving no margin at all.
 * Purging inside a window does not error; it just removes rows the coworker
 * was about to read, so the model answers from a shorter memory than it
 * thinks it has. The contact timeline is the sharp one: it feeds the prompt,
 * so an operator running `--keep-hours 24` truncates what the AI knows about
 * a customer in the middle of a conversation.
 *
 * The windows are declared here and pinned against the Deno sources by
 * tests/residency-keep-window.test.ts, so widening one of them fails until
 * the floor moves with it.
 *
 * THE REPLAY-CRON PRECONDITION. `edge-residency-replay` is deliberately
 * UNSCHEDULED while zero tenants use residency
 * (20260812000200_unschedule_residency_replay.sql). `dual` mode does not
 * replicate without it: the write journal grows and never drains. README
 * step 0 says to re-schedule it before flipping anyone to `dual`, but the
 * admin route offered the flip regardless.
 */

/**
 * Fixed recency windows the engine reads over a PURGED table, which the
 * floor MUST cover. Keys are repo-relative paths; the lockstep test reads
 * each file and checks the literal still matches, so widening one fails
 * until the floor moves with it.
 */
export const RESIDENCY_ENGINE_LOOKBACK_WINDOWS = [
  {
    file: "supabase/functions/_shared/contact_context.ts",
    constant: "CONTACT_TIMELINE_LOOKBACK_HOURS",
    literal: 72,
    hours: 72,
    reads: "sms_outbound_log + voice_call_transcripts, into the model's prompt"
  },
  {
    file: "supabase/functions/_shared/ai_flows/run_context.ts",
    constant: "FLOW_CONTEXT_LOOKBACK_HOURS",
    literal: 72,
    hours: 72,
    reads: "sms_outbound_log, the context behind a flow run"
  },
  {
    file: "supabase/functions/_shared/ai_flows/contact_said.ts",
    constant: "SAID_LOOKBACK_HOURS",
    literal: 72,
    hours: 72,
    reads: "voice_call_transcripts + turns, what the contact said"
  },
  {
    file: "supabase/functions/_shared/call_summary_sweep.ts",
    constant: "CALL_SUMMARY_WINDOW_HOURS",
    literal: 48,
    hours: 48,
    reads: "voice_call_transcripts, calls still awaiting a summary"
  },
  {
    file: "supabase/functions/_shared/do_not_contact_sweep.ts",
    constant: "DO_NOT_CONTACT_SWEEP_WINDOW_HOURS",
    literal: 48,
    hours: 48,
    reads: "voice_call_transcripts + turns, calls still awaiting a do-not-contact check"
  },
  {
    file: "supabase/functions/_shared/needs_human.ts",
    constant: "NEEDS_HUMAN_REPAGE_HOURS",
    literal: 24,
    hours: 24,
    reads: "notifications, to suppress a duplicate human page"
  },
  {
    file: "supabase/functions/_shared/ai_flows/call_guards.ts",
    constant: "DEFAULT_DIAL_WINDOW_HOURS",
    literal: 24,
    hours: 24,
    reads: "voice_outbound_dial_log, the dial-cap backstop"
  }
] as const;

/**
 * Windows over a purged table that a purge can never truncate, because the
 * tenants they read are not tenants a purge can run against.
 *
 * A separate category from "the floor covers it", and one that needs the
 * disjointness spelled out rather than asserted. The lockstep test pins the
 * EVIDENCE, not just the claim, so a change that made the two populations
 * overlap fails here instead of going quietly wrong.
 */
export const RESIDENCY_WINDOWS_OUT_OF_SCOPE = [
  {
    file: "supabase/functions/_shared/hardware_escalation.ts",
    constant: "ADVISOR_WINDOW_DAYS",
    literal: 7,
    hours: 7 * 24,
    reads: "voice_call_transcripts across the fleet",
    /** Pinned by the lockstep test: the advisor's own tenant filter. */
    evidenceFile: "supabase/functions/hardware-escalation-advisor/index.ts",
    evidence: '.in("tier", ["starter", "standard"])',
    why:
      "the advisor scans starter/standard tenants only, and residency is enterprise-only: " +
      "residencyAllowedForTier requires tier === 'enterprise', and residency_purge_business " +
      "itself refuses any tenant that is not enterprise AND in vps mode. The populations " +
      "cannot overlap, so this window is never purged out from under the advisor. Recorded " +
      "rather than omitted, because at 168h it is wider than the floor and would otherwise " +
      "read as an oversight to the next person who checks"
  },
  {
    file: "supabase/functions/_shared/follow_up_cadence.ts",
    constant: "NURTURE_DEFAULT_PAUSE_DAYS",
    literal: 5,
    hours: 5 * 24,
    reads: "email_log + sms_inbound_jobs, the reply cutoff for a nurture pause",
    /** Pinned by the lockstep test: the pause default is a deferral length. */
    evidenceFile: "supabase/functions/_shared/follow_up_cadence.ts",
    evidence: "flowPauseDays ?? cadence.nurture?.pauseDays ?? NURTURE_DEFAULT_PAUSE_DAYS",
    why:
      "a pause length, not a recency window: it sets how long a reply defers the series, and " +
      "the reply cutoff it feeds starts at the run's own recorded pause and excludes the " +
      "opener by its trigger id, so no fixed lookback over email_log depends on the purge " +
      "keeping 120h of rows"
  },
  {
    file: "supabase/functions/_shared/follow_up_cadence.ts",
    constant: "WAIT_SEQUENCE_PAUSE_DAYS",
    literal: 5,
    hours: 5 * 24,
    reads: "email_log + sms_inbound_jobs, the reply cutoff for a wait-sequence pause",
    /** Pinned by the lockstep test: the cutoff derives from the recorded pause end. */
    evidenceFile: "supabase/functions/_shared/follow_up_cadence.ts",
    evidence: "waitUntilMs - WAIT_SEQUENCE_PAUSE_DAYS * RESPONSE_PAUSE_DAY_MS",
    why:
      "a pause length, not a recency window: it sets how long a substantive reply holds " +
      "wait-for-reply follow-up nudges, and the reply cutoff it feeds is derived from the " +
      "run's own recorded pause stamp (the pause end minus this length) with the opener " +
      "excluded by its trigger id, so no fixed lookback over email_log depends on the " +
      "purge keeping 120h of rows"
  },
  {
    file: "supabase/functions/_shared/follow_up_cadence.ts",
    constant: "NURTURE_MIN_INTERVAL_DAYS",
    literal: 7,
    hours: 7 * 24,
    reads: "no purged table: validates and spaces nurture sends",
    /** Pinned by the lockstep test: the bound only validates the cadence interval. */
    evidenceFile: "supabase/functions/_shared/follow_up_cadence.ts",
    evidence: "Nurture interval must be",
    why:
      "a cadence spacing bound, never a query window: it only validates nurture.intervalDays " +
      "and spaces the next send, so no read over a purged table can lose rows to it"
  },
  {
    file: "supabase/functions/_shared/follow_up_cadence.ts",
    constant: "NURTURE_MAX_INTERVAL_DAYS",
    literal: 90,
    hours: 90 * 24,
    reads: "no purged table: validates and spaces nurture sends",
    /** Pinned by the lockstep test: the bound only validates the cadence interval. */
    evidenceFile: "supabase/functions/_shared/follow_up_cadence.ts",
    evidence: "Nurture interval must be",
    why:
      "a cadence spacing bound, never a query window: it only validates nurture.intervalDays " +
      "and spaces the next send, so no read over a purged table can lose rows to it"
  }
] as const;

export const RESIDENCY_MIN_KEEP_HOURS = 72;

export class ResidencyKeepWindowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResidencyKeepWindowError";
  }
}

/** Throws when a purge would cut inside a window the engine still reads. */
export function assertKeepHoursCoversEngineWindows(keepHours: number): void {
  if (Number.isInteger(keepHours) && keepHours >= RESIDENCY_MIN_KEEP_HOURS) return;
  const windows = RESIDENCY_ENGINE_LOOKBACK_WINDOWS.map(
    (w) => `${w.constant}=${w.hours}h (${w.reads})`
  ).join("; ");
  throw new ResidencyKeepWindowError(
    `keep-hours ${keepHours} is below the ${RESIDENCY_MIN_KEEP_HOURS}h engine floor. ` +
      `The coworker reads purged tables over fixed windows: ${windows}. ` +
      "Purging inside one of them does not error, it just removes rows the engine was " +
      "about to read, so the AI answers from a shorter memory than it thinks it has. " +
      "Raise keep-hours, or narrow the engine windows first."
  );
}

export class ResidencyReplayCronError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResidencyReplayCronError";
  }
}

/** Minimal structural client, so callers can pass the service client as-is. */
type CronCheckClient = {
  rpc(fn: string): PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

/**
 * Throws unless the replay cron is scheduled and active.
 *
 * FAILS CLOSED, including when the check itself errors. Wrongly allowing the
 * flip builds a journal that grows forever and replicates nothing, which is
 * discovered late and by hand; wrongly blocking it stops a rare, deliberate
 * maintenance action with a message naming the fix. Only the second is
 * recoverable in a minute.
 */
export async function assertResidencyReplayCronScheduled(
  db: CronCheckClient,
  mode: string
): Promise<void> {
  // Turning residency OFF is always allowed: a tenant must never be wedged
  // forward, the same posture as the tier gate.
  if (mode !== "dual" && mode !== "vps") return;
  const { data, error } = await db.rpc("residency_replay_cron_active");
  if (error || data !== true) {
    throw new ResidencyReplayCronError(
      `cannot flip data residency to '${mode}': the edge-residency-replay cron is not active` +
        (error ? ` (check failed: ${error.message})` : "") +
        ". Without the replayer the write journal never drains, so 'dual' replicates nothing " +
        "and 'vps' would read a box that is missing everything written since the flip. " +
        "Run step 0 of the residency runbook (README, Data residency): re-schedule " +
        "'edge-residency-replay', then verify with " +
        "select jobname, schedule, active from cron.job where jobname = 'edge-residency-replay';"
    );
  }
}
