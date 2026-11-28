/**
 * Resumable term-renewal migration phases (KYP incident, Nov 27 2026).
 *
 * A migration used to run snapshot -> backup -> provision -> restore ->
 * cutover in ONE function invocation with all state in memory. When the
 * sweep function was killed at the 30-minute Vercel cap after deploy, the
 * restore and cutover steps never ran and the watchdog marked the job
 * failed on phase `complete` instead of resuming them.
 *
 * The migration is now a state machine persisted in `coworker_logs`
 * provisioning rows (`migration_deploy` / `migration_deploy_waiting` /
 * `migration_restore` / `migration_verify` / `migration_cutover` /
 * `migration_complete`). Each row's detail bag carries the migration's
 * inputs and durable facts (old/new VM ids, billing ids, backup path,
 * budget start) so any later invocation — sweep retry or watchdog tick —
 * resumes at the first incomplete phase. `complete` (and the job's
 * `succeeded` outcome) is recorded only after cutover finishes.
 *
 * Phase functions are idempotent and re-runnable: re-running a phase
 * re-derives its inputs from the persisted state and from the live rows,
 * and never buys a second box, never re-enables an auto-renew it disabled,
 * and never pools a box twice.
 */

import type { LatestMigrationStatus } from "@/lib/provisioning/progress";

/** A migration phase, as the phase functions and the watchdog see it. */
export type MigrationPhase =
  | "deploy"
  | "restore"
  | "verify"
  | "cutover"
  | "complete";

/** The `coworker_logs` phase string recorded for each migration row. */
export type MigrationPhaseRow =
  | "migration_deploy"
  | "migration_deploy_waiting"
  | "migration_restore"
  | "migration_verify"
  | "migration_cutover"
  | "migration_complete";

/** Progress percent recorded with each migration row. */
const MIGRATION_PHASE_PERCENTS: Record<MigrationPhaseRow, number> = {
  migration_deploy: 25,
  migration_deploy_waiting: 25,
  migration_restore: 50,
  migration_verify: 75,
  migration_cutover: 90,
  migration_complete: 100
};

/**
 * The migration's persisted state. Everything a resume needs is here: the
 * inputs (purpose, tier, size, term), the durable facts (old/new VM ids,
 * billing ids, backup path), and the budget start the 8-minute cutover
 * reserve is computed from. Stored as the detail bag of each migration
 * progress row and copied forward on every phase write.
 */
export type MigrationState = {
  purpose: string;
  requestedBy: string;
  tier: string;
  vpsSize: string;
  billingPeriod: string | null;
  hostingerTerm: string | null;
  oldVmId: number | null;
  oldBillingId: string | null;
  newVmId: number | null;
  newBillingId: string | null;
  orderId: string | null;
  backupPath: string | null;
  /** Epoch ms of the first sweep invocation; the cutover reserve is computed from this, never reset per tick. */
  budgetStartedAtMs: number;
  /** VM id the deploy phase is waiting on (deploy_waiting rows only). */
  waitingVmId: number | null;
  /** Last restore failure, when the restore phase could not be confirmed. */
  restoreError: string | null;
  restoreFailedAt: string | null;
  /** The owner decision email for an unconfirmed restore has been sent. */
  decisionEmailSent: boolean;
};

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Rebuild the migration state from the newest migration progress row. */
export function migrationStateFromStatus(
  status: LatestMigrationStatus
): MigrationState | null {
  if (!status) return null;
  const d = status.detail;
  return {
    purpose: asString(d.purpose) ?? "term_renewal",
    requestedBy: asString(d.requestedBy) ?? "term-renewal-sweep",
    tier: asString(d.tier) ?? "standard",
    vpsSize: asString(d.vpsSize) ?? "kvm2",
    billingPeriod: asString(d.billingPeriod),
    hostingerTerm: asString(d.hostingerTerm),
    oldVmId: asNumber(d.oldVmId),
    oldBillingId: asString(d.oldBillingId),
    newVmId: asNumber(d.newVmId),
    newBillingId: asString(d.newBillingId),
    orderId: asString(d.orderId),
    backupPath: asString(d.backupPath),
    budgetStartedAtMs: asNumber(d.budgetStartedAtMs) ?? Date.parse(status.updatedAt),
    waitingVmId: asNumber(d.waitingVmId),
    restoreError: asString(d.restoreError),
    restoreFailedAt: asString(d.restoreFailedAt),
    decisionEmailSent: d.decisionEmailSent === true
  };
}

/** The state bag as a plain detail record for the next progress row. */
function migrationStateToDetail(state: MigrationState): Record<string, unknown> {
  return { ...state };
}

/**
 * The first phase without a successful completion row. A failure row
 * (status `error`) means its phase never completed, so that phase runs
 * again; a waiting row means deploy bought a box that is still building.
 * Returns null when the migration is complete. It never returns
 * "complete": a completed migration is the null case, so the driver only
 * ever sees the four runnable phases.
 */
export function firstIncompletePhase(
  status: LatestMigrationStatus
): Exclude<MigrationPhase, "complete"> | null {
  if (!status) return "deploy";
  const row = status.phase;
  const failed = status.logStatus === "error";
  switch (row) {
    case "migration_complete":
      return null;
    case "migration_deploy_waiting":
      return "deploy";
    case "migration_deploy":
      return failed ? "deploy" : "restore";
    case "migration_restore":
      return failed ? "restore" : "verify";
    case "migration_verify":
      return failed ? "verify" : "cutover";
    case "migration_cutover":
      // Cutover success is recorded as migration_complete, so any
      // cutover row (success or failure) means cutover runs again.
      return "cutover";
    default:
      // A pre-migration row (or an unknown phase): start from deploy; the
      // deploy phase's guards adopt an already-paid box instead of buying.
      return "deploy";
  }
}

export type RecordMigrationProgress = (params: {
  businessId: string;
  phase: string;
  percent: number;
  message: string;
  source: "vps";
  status?: "thinking" | "success" | "error";
  detail?: Record<string, unknown>;
}) => Promise<unknown>;

/**
 * Record one migration-phase row, copying the state forward so the next
 * invocation can resume from it. A failure row keeps the phase's start
 * percent and status `error`; a completion row carries the phase percent
 * and status `success` (or the default `thinking` for the waiting row).
 */
export async function recordMigrationPhase(
  recordProgress: RecordMigrationProgress,
  params: {
    businessId: string;
    row: MigrationPhaseRow;
    state: MigrationState;
    message: string;
    status?: "thinking" | "success" | "error";
  }
): Promise<void> {
  await recordProgress({
    businessId: params.businessId,
    phase: params.row,
    percent: MIGRATION_PHASE_PERCENTS[params.row],
    message: params.message,
    source: "vps",
    status: params.status,
    detail: migrationStateToDetail(params.state)
  });
}
