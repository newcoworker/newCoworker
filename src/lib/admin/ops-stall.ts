/**
 * Re-kick admin ops jobs whose chain call was lost.
 *
 * The worker saves the row (lease cleared, status still running) and then
 * makes one HTTP call to start the next box. If that call is lost, nothing
 * else retries it. Job 784a7af5 sat at step 4/6 for 30 minutes on
 * 2026-10-17 with lease_until and inflight_index null.
 *
 * This sweep only sends that kick again. It does not run a step. The
 * worker still takes the lease before it touches a box, so a second kick
 * while one is in flight returns busy and does not double-run the step.
 */

/** A row must be this quiet before a lost kick is sent again. */
const OPS_STALL_AGE_MS = 2 * 60 * 1000;

/**
 * Alert once a job has been re-kicked more than this many times. The first
 * few recoveries are the sweep doing its job. Past this, the chain is
 * losing kicks often enough that a person should look.
 */
const OPS_STALL_ALERT_AFTER = 3;

type OpsStallJob = {
  id: string;
  kind: string;
  stepIndex: number;
  stepTotal: number;
  stallKicks: number;
  stallAlertedAt: string | null;
  businessId: string | null;
  updatedAt: string;
  leaseUntil: string | null;
  status: string;
};

type OpsStallSweepDeps = {
  now: () => Date;
  listRunning: () => Promise<OpsStallJob[]>;
  /**
   * Bump the re-kick counter only while the row is still stalled.
   * Null means the worker, or another sweep, already moved the row.
   */
  recordStallKick: (job: OpsStallJob, now: Date) => Promise<number | null>;
  kick: (jobId: string) => Promise<{ ok: boolean; detail: string }>;
  alert: (job: OpsStallJob, kicks: number) => Promise<boolean>;
  markAlerted: (jobId: string, at: string) => Promise<void>;
};

type OpsStallSweepResult = {
  considered: number;
  kicked: number;
  skipped: number;
  alerted: number;
  errors: string[];
};

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function leaseIsOpen(leaseUntil: string | null, nowMs: number): boolean {
  if (leaseUntil === null) return true;
  const leaseMs = Date.parse(leaseUntil);
  if (!Number.isFinite(leaseMs)) return false;
  return leaseMs < nowMs;
}

function selectStalled(rows: OpsStallJob[], now: Date): OpsStallJob[] {
  const cutoff = now.getTime() - OPS_STALL_AGE_MS;
  return rows.filter((row) => {
    if (row.status !== "running") return false;
    if (!leaseIsOpen(row.leaseUntil, now.getTime())) return false;
    const updatedMs = Date.parse(row.updatedAt);
    if (!Number.isFinite(updatedMs)) return false;
    return updatedMs <= cutoff;
  });
}

async function takeKick(
  deps: OpsStallSweepDeps,
  jobId: string
): Promise<{ ok: boolean; detail: string }> {
  try {
    return await deps.kick(jobId);
  } catch (err) {
    return { ok: false, detail: message(err) };
  }
}

export async function sweepStalledAdminOps(deps: OpsStallSweepDeps): Promise<OpsStallSweepResult> {
  const now = deps.now();
  const stalled = selectStalled(await deps.listRunning(), now);
  const result: OpsStallSweepResult = {
    considered: stalled.length,
    kicked: 0,
    skipped: 0,
    alerted: 0,
    errors: []
  };
  for (const job of stalled) {
    try {
      const kicks = await deps.recordStallKick(job, now);
      if (kicks === null) {
        result.skipped += 1;
        continue;
      }
      const kick = await takeKick(deps, job.id);
      if (kick.ok) result.kicked += 1;
      else result.errors.push(`${job.id} kick failed: ${kick.detail}`);
      if (kicks > OPS_STALL_ALERT_AFTER) {
        result.errors.push(
          `${job.id} ${job.kind} re-kicked ${kicks} times at step ${job.stepIndex}/${job.stepTotal}`
        );
        if (job.stallAlertedAt === null) {
          const sent = await deps.alert(job, kicks);
          if (sent) {
            await deps.markAlerted(job.id, now.toISOString());
            result.alerted += 1;
          }
        }
      }
    } catch (err) {
      result.errors.push(`${job.id} ${message(err)}`);
    }
  }
  return result;
}
