/**
 * Fleet term-renewal sweep (cron): before a Stripe-backed tenant's Hostinger
 * box renews at full price, buy a fresh term-priced box when the live catalog
 * first-period price undercuts renewal by at least 10%, then migrate the
 * tenant onto it. A tier resize (the deployed pin is a leftover from an
 * earlier plan) buys the new size even when that SKU is not cheaper.
 * The old box is pooled with auto-renew off and `never_renew: true`.
 *
 * Safety: at most one migration per run; skip businesses with a hardware
 * migration lease; keep the old box renewing until cutover succeeds.
 * All dependencies are injected; the internal route wires production
 * implementations.
 */

import { logger } from "@/lib/logger";
import type { BusinessRow } from "@/lib/db/businesses";
import type { SubscriptionRow } from "@/lib/db/subscriptions";
import { retireVpsSshKeysForVps, type VpsSshKeyRow } from "@/lib/db/vps-ssh-keys";
import type { BillingSubscription, CatalogItem, HostingerClient, VirtualMachine } from "@/lib/hostinger/client";
import {
  hostingerTermForBillingPeriod,
  vpsPriceItemId,
  type HostingerBillingTerm
} from "@/lib/hostinger/provision";
import type { BillingPeriod } from "@/lib/plans/tier";
import { providerUsesHostingerLifecycle, resolveVpsProvider } from "@/lib/vps/provider";
import { sharedHardwareFor } from "@/lib/vps/shared-hardware";
import {
  resolveHardwarePurchaseSize,
  servingHardwareSize,
  vpsSizeFromHostingerPlan,
  type VpsSize
} from "@/lib/vps/size";
import type { OpsHardwareMigrationInput } from "@/lib/email/templates/ops-hardware-migration";
import {
  enqueueProvisioningJob,
  getLastTermRenewalEnqueuedAt,
  heartbeatProvisioningJob,
  markProvisioningJobOutcome,
  runProvisioningJob,
  type EnqueueProvisioningJobInput,
  type ProvisioningJobPurpose,
  type RunProvisioningJobDeps
} from "@/lib/provisioning/jobs";
import {
  getLatestMigrationStatus,
  getLatestProvisioningStatus,
  recordProvisioningProgress,
  type LatestMigrationStatus,
  type LatestProvisioningStatus
} from "@/lib/provisioning/progress";
import { remainingDeployDeadlineMs } from "@/lib/provisioning/orchestrate";
import {
  isHostingerPurchaseLockYieldError,
  MIN_POST_PURCHASE_POLL_MS,
  PURCHASE_LOCK_WAIT_MS
} from "@/lib/hostinger/purchase-lock";
import { renewVpsMigrationLock } from "@/lib/db/vps-migration-locks";
import { resumeMigrationDeploy } from "@/lib/provisioning/resume-migration-deploy";
import {
  firstIncompletePhase,
  isResumableMigrationStatus,
  migrationIdFor,
  migrationStateFromStatus,
  recordMigrationPhase,
  type MigrationPhase,
  type MigrationState
} from "@/lib/vps/migration-phases";
import { sendOwnerEmail } from "@/lib/email/client";
import { getLastAcquiredAtForBusiness, paidThroughFromBillingSub } from "@/lib/db/vps-inventory";
import { tryRecoverDeployCompleteNewBox } from "@/lib/vps/migration-cutover-recovery";
import { sshExec } from "@/lib/hostinger/ssh";
import { isHostingerFlakeError } from "@/lib/hostinger/flake";
import { loadHostingerListsForSweep } from "@/lib/vps/hostinger-list-load";

export const DEFAULT_SAVINGS_THRESHOLD = 0.1;
/**
 * How close a Hostinger renewal has to be before migrating is worth it.
 *
 * This was 30 days, which is wrong for a monthly Hostinger subscription: its
 * next bill is never more than ~30 days out, and its renewal price is
 * permanently above the promotional first-period price, so a box the sweep had
 * just bought re-qualified a day or two later. That ran in production: KYP was
 * migrated 2026-07-29 11:01 UTC and Scar Fairy 2026-07-30 11:01 UTC (one
 * purchase per daily run), and Scar Fairy was moved a second time one day
 * after their planned cutover, stranding the box they had just been put on.
 *
 * Measured in HOURS, not days, because the value is coupled to the cron period
 * and a day-shaped number hides that. The sweep runs `0 11 * * *`, once daily,
 * and every box it buys is bought BY that cron, so the box's renewal
 * anniversary is pinned about a minute after the cron fires (KYP's
 * next_billing_at is 11:01:08Z). A 24h window would therefore straddle its own
 * boundary: the run 24h+68s before renewal falls just outside, the run 68s
 * before falls just inside, and a tenant gets one eligible run with under a
 * minute of runway against a migration that takes 10 to 30 minutes. Half a
 * minute of cold-start jitter flips that to never eligible at all.
 *
 * 36 hours exceeds the 24h cron period, so the run exactly one day before
 * renewal always catches it, with a full day of runway. In practice this buys
 * ~24 hours early. A freshly bought box renews ~30 days out, so it still
 * cannot re-qualify.
 */
export const DEFAULT_RENEWAL_WINDOW_HOURS = 36;
/**
 * How long after buying a term box the same tenant is ineligible for another.
 *
 * The window alone cannot prevent a repeat purchase, because nothing it reads
 * changes when a migration buys a box and then fails. The tenant stays on the
 * old box, still inside the window, and the next daily run buys again;
 * `skipPoolAdopt: true` means it will not reuse the paid box either. #1041 made
 * that path explicit: a failed deploy now refuses cutover and leaves the new
 * box "for the stuck-alert path", which is exactly the state this cooldown has
 * to notice.
 *
 * Seven days covers the whole eligibility window plus slack and stays far
 * short of the ~30 day cycle, so the next renewal is unaffected. Combined with
 * the 36h window a tenant gets exactly one purchase attempt per cycle: the
 * T-24h run buys, and the T-0h run is cooled down (it had no usable runway
 * anyway).
 */
export const DEFAULT_PURCHASE_COOLDOWN_HOURS = 168;
/**
 * Pauses before repeating a virtual-machine GET that failed on a Hostinger
 * blip. Three retries: the 2026-09-28 term-renewal run aborted Scar Fairy
 * because one GET returned HTTP 503, and the sweep reported that as "no
 * resolvable IP" without trying again. A 503, 502, 504, timeout, or network
 * drop is retried. A 404 or any other error is not.
 */
const VM_LOOKUP_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];
const SWEEP_REQUESTED_BY = "term-renewal-sweep";

export type TermRenewalSweepFinding = {
  kind:
    | "skipped_economics"
    | "skipped_guard"
    /**
     * Active subscription with no billing_period: the sweep cannot reason
     * about its renewal, so the tenant is dropped BEFORE evaluation. Typed
     * so the daily report distinguishes "nobody needed action" from "N
     * tenants were never looked at" (HQ's null-period row sat in this blind
     * spot silently).
     */
    | "skipped_no_billing_period"
    | "skipped_in_flight"
    | "skipped_cooldown"
    | "migrated"
    | "migration_failed"
    /**
     * The migration advanced or paused but is resumable (chunked phase
     * done, restore unconfirmed, box still building). The job stays
     * running and the lock stays held for the watchdog's next tick; it
     * is not a failure, so it is not counted in `failures`.
     */
    | "migration_pending";
  businessId: string;
  businessName: string;
  vmId: number;
  nextBillingAt: string | null;
  detail: string;
  /** Present when economics were evaluated. */
  savingsRatio?: number;
};

/** One recorder-countable line per failed migration. */
export function sweepFailureLines(
  findings: Array<{ kind: string; businessName: string; vmId: number; detail: string }>
): string[] {
  return findings
    .filter((f) => f.kind === "migration_failed")
    .map((f) => `${f.businessName} (vm ${f.vmId}): ${f.detail}`);
}

export type TermRenewalSweepResult = {
  checked: number;
  skippedEconomics: number;
  migrated: number;
  findings: TermRenewalSweepFinding[];
  /**
   * migration_failed findings, one line each, under the key the run recorder
   * counts (src/lib/cron/sweep-run.ts reads errors/failures). Without this,
   * the 2026-08-28/29 failed migrations recorded ok=true, error_count=0, and
   * the watchdog paged nothing on night one: a money-path failure must page
   * the same night as a partial failure.
   */
  failures: string[];
  /**
   * Opening Hostinger catalog/billing-list call failed after one retry.
   * The sweep did not throw. The route decides whether this becomes a
   * watchdog-counted failure (repeat in 48h) or a silent warn.
   */
  hostingerUnavailable?: string;
};

export type TermRenewalSweepOptions = {
  savingsThreshold?: number;
  renewalWindowHours?: number;
  purchaseCooldownHours?: number;
  now?: Date;
  /**
   * Delays before each VM-lookup retry. Length is the retry count (the first
   * attempt is not delayed). Defaults to {@link VM_LOOKUP_RETRY_DELAYS_MS}.
   * Tests pass zeros so a 503 path does not sleep.
   */
  vmLookupRetryDelaysMs?: number[];
  /**
   * Run one migration phase per invocation and return, so each invocation
   * stays well under the Vercel cap. The watchdog's next tick runs the
   * following phase. The route passes true; direct callers default to the
   * whole migration in one invocation.
   */
  chunked?: boolean;
};

export type TermRenewalSweepDeps = {
  listBusinesses: () => Promise<BusinessRow[]>;
  listBusinessIdsWithLiveSubscription: (
    businessIds: string[]
  ) => Promise<{
    stripeBacked: Set<string>;
    stripeless: Set<string>;
    cancelAtPeriodEnd: Set<string>;
  }>;
  listSubscriptionsByBusinessIds: (businessIds: string[]) => Promise<Map<string, SubscriptionRow>>;
  /**
   * Every subscription tier per business, current and canceled. A deployed
   * pin that equals one of those tiers' defaults is a leftover plan record,
   * not a choice to keep that box. See `resolveHardwarePurchaseSize`.
   */
  listSubscriptionTiersByBusinessIds: (
    businessIds: string[]
  ) => Promise<Map<string, Array<"starter" | "standard" | "enterprise">>>;
  listCatalog: () => Promise<CatalogItem[]>;
  listBillingSubscriptions: () => Promise<BillingSubscription[]>;
  hasActiveVpsMigrationLock: (businessId: string) => Promise<boolean>;
  tryClaimVpsMigration: (businessId: string, requestedBy: string, targetSize: string) => Promise<boolean>;
  releaseVpsMigrationLock: (businessId: string) => Promise<void>;
  getBusiness: (id: string) => Promise<BusinessRow | null>;
  getSubscription: (businessId: string) => Promise<SubscriptionRow | null>;
  updateSubscription: (
    id: string,
    update: { hostinger_billing_subscription_id: string }
  ) => Promise<unknown>;
  getActiveVpsSshKey: (vpsId: string) => Promise<VpsSshKeyRow | null>;
  /**
   * Retires the old box's key row at teardown so fleet sweeps stop SSHing
   * into it, and so a pooled box carries no active key for its previous
   * tenant. Injected so unit tests can assert the call without a database.
   */
  retireVpsSshKeysForVps?: (vpsId: string) => Promise<number>;
  hostinger: Pick<
    HostingerClient,
    | "getVirtualMachine"
    | "createSnapshot"
    | "stopVirtualMachine"
    | "listBillingSubscriptions"
    | "disableBillingAutoRenewal"
  >;
  backupBusinessData: (
    input: { businessId: string; vpsHost: string },
    deps?: { sshKeyLookup?: (businessId: string) => Promise<VpsSshKeyRow | null> }
  ) => Promise<{ storagePath: string; sizeBytes: number; sha256: string }>;
  restoreBusinessData: (input: { businessId: string; vpsHost: string }) => Promise<unknown>;
  orchestrateProvisioning: (input: {
    businessId: string;
    tier: "starter" | "standard" | "enterprise";
    vpsSize: VpsSize;
    billingPeriod?: SubscriptionRow["billing_period"];
    hostingerTerm?: HostingerBillingTerm | null;
    skipPoolAdopt?: boolean;
    /**
     * Already-paid VM to adopt. The admin retry sets this when inventory
     * holds the box the failed attempt bought. The daily sweep leaves it
     * unset and purchases.
     */
    adoptVmId?: number | null;
    suppressOwnerNotify?: boolean;
    /** Date.now() when the caller's route budget began. */
    deployBudgetStartedAtMs?: number;
    /**
     * Total budget for the purchase/ready wait. Defaults to the
     * provisioner's 25 minutes; the migration passes the remaining route
     * budget so a slow Hostinger build yields instead of burning the
     * sweep function to its cap.
     */
    readyTimeoutMs?: number;
    /**
     * Bounded wait for the account-wide purchase lock. Defaults to the
     * provisioner's 5 minutes; the migration passes the same remaining
     * budget as the ready timeout, so the lock wait cannot eat the whole
     * window before the poll starts.
     */
    purchaseLockWaitMs?: number;
  }) => Promise<{
    vpsId: string;
    hostingerBillingSubscriptionId: string | null;
    /** False when deploy-client.sh did not finish cleanly on the new box. */
    deploySucceeded?: boolean;
  }>;
  /**
   * Most recent moment we started buying a term box for this business, or null
   * when there is no record of one. Backs the purchase cooldown, so it reads
   * the two stamps that survive a failed migration: the ledger row enqueued
   * before the money moves, and the inventory row written right after the
   * purchase returns. Production default reads both; tests inject.
   */
  getLastTermPurchaseAt?: (businessId: string) => Promise<Date | null>;
  /** Injected so unit tests can skip the real provisioning_jobs ledger. */
  enqueueProvisioningJob?: (input: EnqueueProvisioningJobInput) => Promise<void>;
  runProvisioningJob?: typeof runProvisioningJob;
  /** Marks the ledger succeeded only after cutover finishes. */
  markProvisioningJobOutcome?: typeof markProvisioningJobOutcome;
  /**
   * Bumps the migration job's heartbeat so the stuck-job checker cannot
   * claim it while cutover runs. Tests inject a stub; production uses the
   * shared helper, which never throws.
   */
  heartbeatProvisioningJob?: typeof heartbeatProvisioningJob;
  /**
   * When provision throws, probe whether the new box is already deploy-complete
   * so cutover can continue. Tests inject a stub; production uses the shared
   * recovery helper.
   */
  tryRecoverDeployCompleteNewBox?: typeof tryRecoverDeployCompleteNewBox;
  /**
   * Records a provisioning progress row. Migration phases write through it
   * so the state machine persists in coworker_logs. Production default is
   * recordProvisioningProgress; tests inject a capturing stub.
   */
  recordProgress?: typeof recordProvisioningProgress;
  /**
   * Reads the newest `migration_*` progress row (the migration's persisted
   * state). Production default is getLatestMigrationStatus.
   */
  getLatestMigrationStatus?: typeof getLatestMigrationStatus;
  /**
   * Reads the newest provisioning progress row, for the deploy phase's
   * mid-deploy detection. Production default is getLatestProvisioningStatus.
   */
  getLatestProvisioningStatus?: typeof getLatestProvisioningStatus;
  /**
   * Renews the migration lease before each phase (60-minute TTL). A lapsed
   * lease is re-claimed under the same identity. Production default is
   * renewVpsMigrationLock.
   */
  renewVpsMigrationLock?: typeof renewVpsMigrationLock;
  /**
   * Resumes a detached in-flight deploy on the current box (no acquireVps).
   * Production default is resumeMigrationDeploy; tests inject a stub.
   */
  resumeMigrationDeploy?: (input: { businessId: string }) => Promise<{
    hostingerBillingSubscriptionId: string | null;
    vpsId: string;
  }>;
  /**
   * Sends the owner the actionable decision email when a restore cannot be
   * confirmed. Production default sends via sendOwnerEmail; tests inject a
   * stub. Best-effort: a failure never fails the migration.
   */
  sendOwnerDecisionEmail?: (input: {
    businessId: string;
    businessName: string;
    ownerEmail: string;
    subject: string;
    text: string;
  }) => Promise<void>;
  /** Clock for budget math. Production default is Date.now. */
  nowMs?: () => number;
  releaseVpsToPool: (input: {
    vmId: number;
    plan: VpsSize;
    hostingerBillingSubscriptionId?: string | null;
    /** Hostinger paid-through, so the pool knows this box's runway immediately. */
    expiresAt?: string | null;
    notes?: string | null;
  }) => Promise<unknown>;
  markVpsNeverRenew: (vmId: number) => Promise<void>;
  sendOpsEmail: (input: Omit<OpsHardwareMigrationInput, "siteUrl">) => Promise<void>;
};

/**
 * The migrate-only subset of {@link TermRenewalSweepDeps}: everything
 * `migrateTenantToFreshBox` / `resumeMigration` touch. The sweep-only
 * fields (candidate scan, economics, cooldown) are excluded so the
 * provisioning watchdog can wire a resume without rebuilding the sweep.
 */
export type MigrateTenantDeps = Pick<
  TermRenewalSweepDeps,
  | "tryClaimVpsMigration"
  | "releaseVpsMigrationLock"
  | "getBusiness"
  | "getSubscription"
  | "updateSubscription"
  | "getActiveVpsSshKey"
  | "retireVpsSshKeysForVps"
  | "hostinger"
  | "backupBusinessData"
  | "restoreBusinessData"
  | "orchestrateProvisioning"
  | "enqueueProvisioningJob"
  | "runProvisioningJob"
  | "markProvisioningJobOutcome"
  | "heartbeatProvisioningJob"
  | "tryRecoverDeployCompleteNewBox"
  | "recordProgress"
  | "getLatestMigrationStatus"
  | "getLatestProvisioningStatus"
  | "renewVpsMigrationLock"
  | "resumeMigrationDeploy"
  | "sendOwnerDecisionEmail"
  | "nowMs"
  | "releaseVpsToPool"
  | "markVpsNeverRenew"
  | "sendOpsEmail"
>;

type SweepCandidate = {
  business: BusinessRow;
  vmId: number;
  vpsSize: VpsSize;
  subscription: SubscriptionRow;
  billingSub: BillingSubscription;
  nextBillingAt: string;
};

/**
 * One migration per run, so a size correction must not lose the only slot
 * to a same-size savings buy that happens to renew sooner. Resizes sort
 * first. Inside a rank, the soonest `nextBillingAt` still wins. A late
 * candidate stays in the list: dropping it would make a miss permanent.
 */
function compareRenewalCandidates(
  a: SweepCandidate,
  b: SweepCandidate,
  tiersByBusiness: ReadonlyMap<string, readonly ("starter" | "standard" | "enterprise")[]>
): number {
  const rank = (candidate: SweepCandidate): number => {
    const deployed = servingHardwareSize({
      tier: candidate.business.tier,
      deployedPin: candidate.business.vps_size,
      tiersOldestFirst: tiersByBusiness.get(candidate.business.id) ?? []
    });
    return candidate.vpsSize !== deployed ? 0 : 1;
  };
  const byRank = rank(a) - rank(b);
  if (byRank !== 0) return byRank;
  return new Date(a.nextBillingAt).getTime() - new Date(b.nextBillingAt).getTime();
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A provisioning row belongs to this migration only when it was written
 * strictly after the migration's budget start.
 *
 * On a fresh start the newest `coworker_logs` row is usually the original
 * signup (`ops_new_signup_alert_sent` at 100% success). Reading that as
 * deploy-complete aborts the migration before any box is bought. A resume
 * keeps the original budget start, so rows the orchestrator wrote during
 * this attempt are strictly newer and still count.
 */
function provisioningProgressBelongsToMigration(
  latest: NonNullable<LatestProvisioningStatus>,
  migrationStartedAtMs: number
): boolean {
  const updatedAtMs = Date.parse(latest.updatedAt);
  return Number.isFinite(updatedAtMs) && updatedAtMs > migrationStartedAtMs;
}

/** True for a Hostinger blip a second GET can ride out. Not a 4xx. */
function isRetryableHostingerVmLookup(err: unknown): boolean {
  if (isHostingerFlakeError(err)) return true;
  return /Hostinger API HTTP 50[234]\b/.test(errMsg(err));
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * GET one virtual machine, retrying a 502/503/504, timeout, or network drop.
 * `delaysMs.length` is the number of retries after the first attempt.
 */
async function readVirtualMachine(
  hostinger: Pick<HostingerClient, "getVirtualMachine">,
  vmId: number,
  delaysMs: number[]
): Promise<VirtualMachine> {
  let attempt = 0;
  while (true) {
    try {
      return await hostinger.getVirtualMachine(vmId);
    } catch (err) {
      if (attempt >= delaysMs.length || !isRetryableHostingerVmLookup(err)) throw err;
      const delayMs = delaysMs[attempt] ?? 0;
      attempt += 1;
      logger.warn("term-renewal sweep: VM lookup failed, retrying", {
        vmId,
        attempt,
        attempts: delaysMs.length + 1,
        delayMs,
        error: errMsg(err)
      });
      await sleepMs(delayMs);
    }
  }
}

/**
 * Latest of the two stamps that outlive a failed term purchase. Either can be
 * missing on its own: the ledger row is overwritten by a later enqueue of a
 * different purpose, and the inventory write is best-effort after the purchase
 * returns. Taking the max means one surviving stamp is enough to cool down.
 */
export function latestPurchaseStamp(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

/* c8 ignore start -- production wiring for the cooldown reads; tests inject */
async function defaultGetLastTermPurchaseAt(businessId: string): Promise<Date | null> {
  const [enqueuedAt, acquiredAt] = await Promise.all([
    getLastTermRenewalEnqueuedAt(businessId),
    getLastAcquiredAtForBusiness(businessId)
  ]);
  return latestPurchaseStamp(enqueuedAt, acquiredAt);
}
/* c8 ignore stop */

async function markMigrationJobFailed(
  deps: Pick<TermRenewalSweepDeps, "markProvisioningJobOutcome">,
  businessId: string,
  message: string,
  purpose: ProvisioningJobPurpose
): Promise<void> {
  /* c8 ignore next -- production ledger default; tests inject */
  const mark = deps.markProvisioningJobOutcome ?? markProvisioningJobOutcome;
  // Scope the write to this migration's in-flight job. A failure before
  // enqueue must leave the completed signup row (purpose signup, status
  // succeeded) untouched: that row is the only one until enqueue replaces it.
  await mark(businessId, "failed", message, undefined, {
    onlyInFlightPurpose: purpose
  }).catch((err: unknown) => {
    logger.warn("term-renewal sweep: markProvisioningJobOutcome(failed) failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  });
}

export function tenantVmId(business: BusinessRow): number | null {
  if (!providerUsesHostingerLifecycle(resolveVpsProvider(business.vps_provider))) return null;
  const vmId = Number.parseInt(business.hostinger_vps_id ?? "", 10);
  return Number.isFinite(vmId) && vmId > 0 ? vmId: null;
}

/** First-period cents from a catalog price row (`first_period_price ?? price`). */
export function catalogFirstPeriodCents(price: { price: number; first_period_price?: number }): number {
  return price.first_period_price ?? price.price;
}

/** Savings ratio: (renewal - first) / renewal. Zero when renewal is non-positive. */
export function renewalSavingsRatio(renewalCents: number, firstPeriodCents: number): number {
  if (renewalCents <= 0) return 0;
  return (renewalCents - firstPeriodCents) / renewalCents;
}

export function meetsRenewalSavingsThreshold(
  renewalCents: number,
  firstPeriodCents: number,
  threshold = DEFAULT_SAVINGS_THRESHOLD
): boolean {
  return renewalSavingsRatio(renewalCents, firstPeriodCents) >= threshold;
}

/** Resolve the catalog first-period price for a size at the tenant's contract term. */
export function findCatalogFirstPeriodCents(
  catalog: CatalogItem[],
  size: VpsSize,
  billingPeriod: BillingPeriod
): number | null {
  const itemId = vpsPriceItemId(size, hostingerTermForBillingPeriod(billingPeriod));
  for (const item of catalog) {
    const price = item.prices.find((p) => p.id === itemId);
    if (price) return catalogFirstPeriodCents(price);
  }
  return null;
}

/** True when `nextBillingAt` falls between `now` and `now + windowHours`. */
export function isWithinRenewalWindow(
  nextBillingAt: string,
  now: Date,
  windowHours = DEFAULT_RENEWAL_WINDOW_HOURS
): boolean {
  const next = new Date(nextBillingAt);
  if (Number.isNaN(next.getTime())) return false;
  const diffMs = next.getTime() - now.getTime();
  if (diffMs < 0) return false;
  return diffMs <= windowHours * 60 * 60 * 1000;
}

/**
 * True when a term box was bought for this business too recently to buy
 * another. `lastPurchaseAt` is null when we have no record of one.
 */
export function isWithinPurchaseCooldown(
  lastPurchaseAt: Date | null,
  now: Date,
  cooldownHours = DEFAULT_PURCHASE_COOLDOWN_HOURS
): boolean {
  if (!lastPurchaseAt) return false;
  const sincePurchaseMs = now.getTime() - lastPurchaseAt.getTime();
  if (sincePurchaseMs < 0) return true;
  return sincePurchaseMs <= cooldownHours * 60 * 60 * 1000;
}

export function resolveBillingSub(
  subscription: SubscriptionRow,
  vm: VirtualMachine,
  subsById: Map<string, BillingSubscription>
): BillingSubscription | null {
  // Partial cutover is rejected earlier via isPartialTermCutover; by the time
  // we resolve, the row and VM billing ids either agree or one side is missing.
  const fromSubRow = subscription.hostinger_billing_subscription_id
    ? subsById.get(subscription.hostinger_billing_subscription_id) ?? null
    : null;
  if (fromSubRow) return fromSubRow;
  if (typeof vm.subscription_id === "string" && vm.subscription_id.length > 0) {
    return subsById.get(vm.subscription_id) ?? null;
  }
  return null;
}

/** True when the live VM's billing id disagrees with the subscription row. */
export function isPartialTermCutover(
  subscription: Pick<SubscriptionRow, "hostinger_billing_subscription_id">,
  vm: Pick<VirtualMachine, "subscription_id">
): boolean {
  const rowId = subscription.hostinger_billing_subscription_id;
  const vmId = typeof vm.subscription_id === "string" ? vm.subscription_id : null;
  return Boolean(rowId && vmId && rowId !== vmId);
}

export function nextBillingTimestamp(sub: BillingSubscription): string | null {
  return sub.next_billing_at ?? sub.expires_at ?? null;
}

export async function runTermRenewalSweep(
  deps: TermRenewalSweepDeps,
  options: TermRenewalSweepOptions = {}
): Promise<TermRenewalSweepResult> {
  const now = options.now ?? new Date();
  // The route's maxDuration budget starts HERE, not when a candidate's
  // migration begins: the fleet scan and per-candidate VM lookups below run
  // under the same ceiling and can take minutes.
  const sweepStartedAtMs = Date.now();
  const savingsThreshold = options.savingsThreshold ?? DEFAULT_SAVINGS_THRESHOLD;
  const renewalWindowHours = options.renewalWindowHours ?? DEFAULT_RENEWAL_WINDOW_HOURS;
  const purchaseCooldownHours = options.purchaseCooldownHours ?? DEFAULT_PURCHASE_COOLDOWN_HOURS;
  /* c8 ignore next -- production cooldown default; tests inject */
  const getLastTermPurchaseAt = deps.getLastTermPurchaseAt ?? defaultGetLastTermPurchaseAt;
  const vmLookupRetryDelaysMs = options.vmLookupRetryDelaysMs ?? VM_LOOKUP_RETRY_DELAYS_MS;

  const businessesP = deps.listBusinesses();
  const lists = await loadHostingerListsForSweep({
    listCatalog: deps.listCatalog,
    listBillingSubscriptions: deps.listBillingSubscriptions
  });
  const businesses = await businessesP;
  if (!lists.ok) {
    logger.warn("term-renewal sweep: Hostinger list failed", { error: lists.detail });
    return {
      checked: 0,
      skippedEconomics: 0,
      migrated: 0,
      findings: [],
      failures: [],
      hostingerUnavailable: lists.detail
    };
  }
  const { catalog, billingSubs } = lists.lists;
  const subsById = new Map(billingSubs.map((sub) => [sub.id, sub]));

  const hostingerCandidates = businesses
    .map((business) => ({ business, vmId: tenantVmId(business) }))
    .filter(
      (entry): entry is { business: BusinessRow; vmId: number } =>
        entry.vmId !== null && entry.business.status !== "wiped"
    );

  const liveIds = await deps.listBusinessIdsWithLiveSubscription(
    hostingerCandidates.map((entry) => entry.business.id)
  );
  // A tenant who scheduled cancellation had Hostinger auto-renew deliberately
  // disabled by #999 so the box lapses with them. Buying them a fresh box at
  // their contract term undoes that, and the new box renews. Mirrors the same
  // exclusion in billing-posture.ts.
  const stripeBacked = hostingerCandidates.filter(
    (entry) =>
      liveIds.stripeBacked.has(entry.business.id) &&
      !liveIds.cancelAtPeriodEnd.has(entry.business.id)
  );

  const stripeBackedIds = stripeBacked.map((entry) => entry.business.id);
  const subByBusiness = await deps.listSubscriptionsByBusinessIds(stripeBackedIds);
  const tiersByBusiness = await deps.listSubscriptionTiersByBusinessIds(stripeBackedIds);

  const findings: TermRenewalSweepFinding[] = [];
  const candidates: SweepCandidate[] = [];
  for (const { business, vmId } of stripeBacked) {
    const subscription = subByBusiness.get(business.id);
    if (!subscription || subscription.status !== "active") continue;
    if (!subscription.billing_period) {
      findings.push({
        kind: "skipped_no_billing_period",
        businessId: business.id,
        businessName: business.name,
        vmId,
        nextBillingAt: null,
        detail:
          "active subscription has no billing_period; the sweep cannot evaluate its renewal " +
          "(set the period, or record why this tenant is exempt)"
      });
      continue;
    }

    let vm: VirtualMachine;
    try {
      vm = await readVirtualMachine(deps.hostinger, vmId, vmLookupRetryDelaysMs);
    } catch (err) {
      logger.warn("term-renewal sweep: VM lookup failed", {
        businessId: business.id,
        vmId,
        error: errMsg(err)
      });
      continue;
    }

    if (isPartialTermCutover(subscription, vm)) {
      findings.push({
        kind: "skipped_guard",
        businessId: business.id,
        businessName: business.name,
        vmId,
        nextBillingAt: null,
        detail:
          "partial cutover detected: businesses.hostinger_vps_id billing id differs from " +
          "subscriptions.hostinger_billing_subscription_id; manual recovery required before retry"
      });
      continue;
    }

    const billingSub = resolveBillingSub(subscription, vm, subsById);
    if (!billingSub) continue;

    const nextBillingAt = nextBillingTimestamp(billingSub);
    if (!nextBillingAt || !isWithinRenewalWindow(nextBillingAt, now, renewalWindowHours)) {
      continue;
    }

    const vpsSize = resolveHardwarePurchaseSize({
      tier: business.tier,
      deployedPin: business.vps_size,
      override: business.vps_size_override,
      priorTiers: tiersByBusiness.get(business.id) ?? [],
      hasLiveBox: true
    });
    candidates.push({
      business,
      vmId,
      vpsSize,
      subscription,
      billingSub,
      nextBillingAt
    });
  }

  candidates.sort((a, b) => compareRenewalCandidates(a, b, tiersByBusiness));

  let skippedEconomics = 0;
  let migrated = 0;

  for (const candidate of candidates) {
    const { business, vmId, vpsSize, subscription, billingSub, nextBillingAt } = candidate;
    // Recomputed here, not in the scan loop: that loop's locals are out of
    // scope, and the email plus the savings bypass both need this pair.
    const deployedSize = servingHardwareSize({
      tier: business.tier,
      deployedPin: business.vps_size,
      tiersOldestFirst: tiersByBusiness.get(business.id) ?? []
    });
    const tierResize = vpsSize !== deployedSize;

    // Note: never_renew on an ASSIGNED tenant box is a migration SIGNAL (billing
    // posture nags until we move them off sunk-cost hardware). Do not skip.

    if (await deps.hasActiveVpsMigrationLock(business.id)) {
      findings.push({
        kind: "skipped_in_flight",
        businessId: business.id,
        businessName: business.name,
        vmId,
        nextBillingAt,
        detail: "a hardware migration lease is already held for this business"
      });
      continue;
    }

    const guard = guardCandidate(business);
    if (guard) {
      findings.push({
        kind: "skipped_guard",
        businessId: business.id,
        businessName: business.name,
        vmId,
        nextBillingAt,
        detail: guard
      });
      continue;
    }

    // Still eligible AND we bought them a term box recently means the earlier
    // purchase never completed its cutover: the tenant is on the old box, the
    // paid new one is stranded, and buying again just strands another. Checked
    // before the lease claim so a cooled-down tenant does not burn it.
    const lastPurchaseAt = await getLastTermPurchaseAt(business.id);
    if (lastPurchaseAt && isWithinPurchaseCooldown(lastPurchaseAt, now, purchaseCooldownHours)) {
      const detail =
        `a term box was bought for this business at ${lastPurchaseAt.toISOString()}, ` +
        `inside the ${purchaseCooldownHours}h purchase cooldown, and they are still ` +
        "eligible: the earlier purchase did not finish cutover. Not buying another; " +
        "finish or unwind that box first";
      logger.warn("term-renewal sweep: purchase cooldown", {
        businessId: business.id,
        vmId,
        lastPurchaseAt: lastPurchaseAt.toISOString(),
        nextBillingAt
      });
      findings.push({
        kind: "skipped_cooldown",
        businessId: business.id,
        businessName: business.name,
        vmId,
        nextBillingAt,
        detail
      });
      continue;
    }

    const renewalCents = billingSub.renewal_price ?? billingSub.total_price ?? 0;
    const firstPeriodCents = findCatalogFirstPeriodCents(
      catalog,
      vpsSize,
      subscription.billing_period!
    );
    if (firstPeriodCents === null) {
      skippedEconomics += 1;
      findings.push({
        kind: "skipped_economics",
        businessId: business.id,
        businessName: business.name,
        vmId,
        nextBillingAt,
        detail: `no catalog first-period price for ${vpsSize} at ${subscription.billing_period}`
      });
      continue;
    }

    const savingsRatio = renewalSavingsRatio(renewalCents, firstPeriodCents);
    // A same-size repurchase exists to capture the promo price, so it waits
    // for the 10% gate. A tier resize is the plan the customer already paid
    // for: skipping it because the new SKU is not cheaper would leave a
    // Starter on kvm2, or an Enterprise upgrade on kvm2, until the catalog
    // happens to look like a bargain.
    if (
      !tierResize &&
      !meetsRenewalSavingsThreshold(renewalCents, firstPeriodCents, savingsThreshold)
    ) {
      skippedEconomics += 1;
      findings.push({
        kind: "skipped_economics",
        businessId: business.id,
        businessName: business.name,
        vmId,
        nextBillingAt,
        savingsRatio,
        detail:
          `renewal $${(renewalCents / 100).toFixed(2)} vs first-period ` +
          `$${(firstPeriodCents / 100).toFixed(2)} saves ${(savingsRatio * 100).toFixed(1)}% ` +
          `(need ${(savingsThreshold * 100).toFixed(0)}%)`
      });
      continue;
    }

    const claimed = await deps.tryClaimVpsMigration(business.id, SWEEP_REQUESTED_BY, vpsSize);
    if (!claimed) {
      findings.push({
        kind: "skipped_in_flight",
        businessId: business.id,
        businessName: business.name,
        vmId,
        nextBillingAt,
        detail: "could not claim migration lease (another migration may have started)"
      });
      continue;
    }

    // Decided by the outcome: a terminal outcome releases the lease, a
    // resumable one keeps it held for the watchdog. Defaults to release
    // so a throw also frees the lease.
    let releaseLock = true;
    try {
      const outcome = await migrateTenantToFreshBox(
        {
          businessId: business.id,
          vpsSize,
          fromSize: deployedSize,
          economicsDetail:
            `${tierResize ? `Tier resize ${deployedSize} to ${vpsSize}. ` : ""}` +
            `Renewal $${(renewalCents / 100).toFixed(2)} vs fresh first-period ` +
            `$${(firstPeriodCents / 100).toFixed(2)} (${(savingsRatio * 100).toFixed(1)}% savings). ` +
            `Next billing: ${nextBillingAt}.`,
          purpose: "term_renewal",
          requestedBy: SWEEP_REQUESTED_BY,
          // Re-buy the term the tenant's box already runs on. Explicit
          // because the purchase DEFAULT is now monthly: inheriting it would
          // silently downgrade every renewal replacement to a monthly box.
          // Non-null: the candidate scan skips a subscription without one.
          hostingerTerm: hostingerTermForBillingPeriod(subscription.billing_period!),
          paidThroughAt: paidThroughFromBillingSub(billingSub),
          budgetStartedAtMs: sweepStartedAtMs,
          vmLookupRetryDelaysMs
        },
        deps,
        { chunked: options.chunked ?? false }
      );
      releaseLock = outcome.terminal;
      if (outcome.ok) {
        migrated = 1;
        findings.push({
          kind: "migrated",
          businessId: business.id,
          businessName: business.name,
          vmId,
          nextBillingAt,
          savingsRatio,
          detail: outcome.detail
        });
      } else if (outcome.terminal) {
        findings.push({
          kind: "migration_failed",
          businessId: business.id,
          businessName: business.name,
          vmId,
          nextBillingAt,
          savingsRatio,
          detail: outcome.detail
        });
      } else {
        // Resumable pause (chunked phase done, restore unconfirmed, box
        // still building): not a failure, and the lock stays held below.
        findings.push({
          kind: "migration_pending",
          businessId: business.id,
          businessName: business.name,
          vmId,
          nextBillingAt,
          savingsRatio,
          detail: outcome.detail
        });
      }
    } finally {
      // Terminal only: a resumable migration keeps its lease so the next
      // sweep cannot start a competing migration while the watchdog is
      // resuming this one's persisted phases.
      if (releaseLock) {
        try {
          await deps.releaseVpsMigrationLock(business.id);
        } catch (releaseErr) {
          logger.warn("term-renewal sweep: migration lock release failed", {
            businessId: business.id,
            error: errMsg(releaseErr)
          });
        }
      }
    }
    break;
  }

  return {
    checked: candidates.length,
    skippedEconomics,
    migrated,
    findings,
    failures: sweepFailureLines(findings)
  };
}

export function guardCandidate(business: BusinessRow): string | null {
  const vpsProvider = resolveVpsProvider(business.vps_provider);
  if (!providerUsesHostingerLifecycle(vpsProvider)) {
    return `vps_provider=${vpsProvider}: term-renewal sweep is Hostinger-only`;
  }
  const residencyMode = business.data_residency_mode ?? "supabase";
  if (residencyMode !== "supabase") {
    return `data_residency_mode=${residencyMode}: migration would strand the box datastore`;
  }
  const shared = sharedHardwareFor(business.id);
  if (shared) {
    return `${shared.businessName} runs on shared hardware (VM ${shared.vmId})`;
  }
  return null;
}

/**
 * The migration outcome. `terminal` decides the lease and the ledger:
 * a terminal outcome releases the migration lock (and, on failure, the job
 * is marked failed); a non-terminal outcome means the migration advanced
 * or paused but is resumable, so the job stays running and the lock stays
 * held for the watchdog's next tick.
 */
export type MigrateOutcome =
  | { ok: true; detail: string; terminal: true }
  | { ok: false; detail: string; terminal: boolean; phaseCompleted?: MigrationPhase };

type MigrateTenantToFreshBoxInput = {
  businessId: string;
  vpsSize: VpsSize;
  /**
   * Size of the box being replaced. The caller computes this with
   * `servingHardwareSize`: a null pin is the legacy size of the oldest
   * plan, not the current tier's fallback.
   */
  fromSize: VpsSize;
  /**
   * Human-readable "why we are doing this" line for the ops emails. The
   * two sweeps that share this migration justify it differently (renewal
   * price vs contract coverage), so the reasoning is the caller's to
   * write and this function only relays it.
   */
  economicsDetail: string;
  /**
   * Ledger purpose for the provisioning job. Distinct per sweep so each
   * one's purchase cooldown sees only its OWN purchases.
   */
  purpose: ProvisioningJobPurpose;
  /** Who claimed the migration lease; shown in the ops email. */
  requestedBy: string;
  /**
   * Explicit Hostinger term to buy. The contract-upgrade sweep computes
   * this from the tenant's REMAINING contract, which is not always the
   * term their billing period implies. Null keeps the legacy behavior of
   * deriving it from the subscription's billing period.
   */
  hostingerTerm: HostingerBillingTerm | null;
  /**
   * Hostinger paid-through for the OLD box, recorded on the pooled row.
   * Deliberately not nextBillingAt: that helper prefers next_billing_at,
   * while vps_inventory.expires_at means paid-through and
   * paidThroughFromBillingSub prefers expires_at. Using the wrong one can
   * record a later date than the box actually has and weaken the runway
   * floor this stamping exists to feed.
   */
  paidThroughAt: string | null;
  /** Date.now() when the sweep route began, for the deploy budget. */
  budgetStartedAtMs: number;
  /**
   * Internal: true when called from resumeMigration (the watchdog path).
   * Only a resume may treat a complete row as a no-op; a fresh start
   * ignores it and starts a new migration instead.
   */
  resume?: boolean;
  /**
   * When set, the provision adopts this VM instead of purchasing. Closed
   * over by the orchestrate callback below (that object is rebuilt field
   * by field). Not written to the job row.
   */
  adoptVmId?: number | null;
  /** See {@link TermRenewalSweepOptions.vmLookupRetryDelaysMs}. */
  vmLookupRetryDelaysMs?: number[];
};

/**
 * Input for resuming a migration from the watchdog. The persisted
 * migration state carries the original inputs; these fields are only the
 * fallback for a migration killed before its first phase row, where they
 * are re-derived from the live rows and the job row instead.
 */
export type ResumeMigrationInput = {
  businessId: string;
  purpose: ProvisioningJobPurpose;
  /** Null when the job row never recorded one (the migrate derives it). */
  vpsSize?: VpsSize | null;
  hostingerTerm?: HostingerBillingTerm | null;
  billingPeriod?: SubscriptionRow["billing_period"];
};

export async function migrateTenantToFreshBox(
  input: MigrateTenantToFreshBoxInput,
  deps: MigrateTenantDeps,
  opts: { chunked?: boolean } = {}
): Promise<MigrateOutcome> {
  // Whole-migration heartbeat: the cutover phases (restore especially)
  // write no progress rows, so a background beat every 60s keeps the job
  // fresh for the stuck-job checker from job start to job end. A failed
  // beat never fails the migration: the ledger write is bookkeeping, the
  // cutover is the work.
  /* c8 ignore next -- production default; tests inject */
  const beat = deps.heartbeatProvisioningJob ?? heartbeatProvisioningJob;
  const heartbeat = async (): Promise<void> => {
    await beat(input.businessId).catch((err: unknown) => {
      logger.warn("term-renewal sweep: heartbeat failed (continuing)", {
        businessId: input.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    });
  };
  const timer = setInterval(() => {
    void heartbeat();
  }, 60_000);
  try {
    return await migrateTenantToFreshBoxBody(input, deps, opts);
  } finally {
    clearInterval(timer);
  }
}

/**
 * Resume a migration at its first incomplete phase. Used by the
 * provisioning watchdog (and any later caller) when a sweep invocation
 * died mid-migration: the persisted `migration_*` progress rows carry
 * the state, so the resume re-enters at deploy / restore / verify /
 * cutover instead of re-buying or failing the job closed. Releases the
 * migration lock on a terminal outcome; a non-terminal outcome keeps
 * the lock held for the next tick.
 */
export async function resumeMigration(
  input: ResumeMigrationInput,
  deps: MigrateTenantDeps,
  opts: { chunked?: boolean } = {}
): Promise<MigrateOutcome> {
  const { businessId } = input;
  const nowMs = deps.nowMs ?? Date.now;
  const status =
    await (deps.getLatestMigrationStatus ?? getLatestMigrationStatus)(businessId);
  const releaseLock = async (): Promise<void> => {
    await deps.releaseVpsMigrationLock(businessId).catch((err: unknown) => {
      logger.warn("term-renewal sweep: migration lock release failed", {
        businessId,
        error: errMsg(err)
      });
    });
  };

  const biz = await deps.getBusiness(businessId);
  if (!biz) {
    return { ok: false, terminal: true, detail: "business not found" };
  }
  // Only a recent incomplete row is this migration's state. A stale row
  // belongs to an attempt the watchdog stopped retrying, so the resume
  // re-derives from the live rows instead of adopting its old box ids
  // and dead budget; the body stops terminally when the stale row
  // already paid for a box, and no-ops when the row is complete.
  const persisted = isResumableMigrationStatus(status, nowMs())
    ? migrationStateFromStatus(status)
    : null;

  const sub = await deps.getSubscription(businessId);
  const activeSub = sub && sub.status === "active" ? sub : null;

  const vpsSize =
    (persisted?.vpsSize as VpsSize | undefined) ??
    input.vpsSize ??
    (biz.vps_size as VpsSize | null) ??
    "kvm2";
  // The size being replaced: the old box's own plan when it can be read,
  // else the target size (the value only feeds the ops emails).
  let fromSize: VpsSize = vpsSize;
  const oldVmIdRaw = persisted?.oldVmId ?? biz.hostinger_vps_id;
  if (oldVmIdRaw != null) {
    try {
      const oldVm = await readVirtualMachine(
        deps.hostinger,
        Number(oldVmIdRaw),
        VM_LOOKUP_RETRY_DELAYS_MS
      );
      fromSize = vpsSizeFromHostingerPlan(oldVm.plan) ?? vpsSize;
    } catch {
      /* keep the target size */
    }
  }

  const outcome = await migrateTenantToFreshBox(
    {
      businessId,
      vpsSize,
      fromSize,
      economicsDetail:
        persisted?.newVmId != null
          ? `Resumed ${persisted.purpose} migration (new srv${persisted.newVmId}).`
          : `Resumed ${input.purpose} migration for ${biz.name}.`,
      purpose: input.purpose,
      requestedBy: persisted?.requestedBy ?? SWEEP_REQUESTED_BY,
      hostingerTerm:
        (persisted?.hostingerTerm as HostingerBillingTerm | null) ??
        input.hostingerTerm ??
        (activeSub?.billing_period
          ? hostingerTermForBillingPeriod(activeSub.billing_period)
          : null),
      paidThroughAt: persisted?.paidThroughAt ?? null,
      budgetStartedAtMs: persisted?.budgetStartedAtMs ?? nowMs(),
      resume: true,
      vmLookupRetryDelaysMs: VM_LOOKUP_RETRY_DELAYS_MS
    },
    deps,
    opts
  );

  if (outcome.terminal) {
    // The migration is done one way or the other: free the lease so a
    // later sweep can start a fresh migration (or re-enter this one's
    // persisted phases) instead of waiting out the 60-minute TTL.
    await releaseLock();
  }
  return outcome;
}

/** One phase's result. `state` is the state to persist forward. */
type PhaseResult = {
  ok: boolean;
  terminal: boolean;
  detail: string;
  state: MigrationState;
};

function phaseOk(state: MigrationState, detail: string): PhaseResult {
  return { ok: true, terminal: false, detail, state };
}

function phaseFailed(
  state: MigrationState,
  detail: string,
  terminal: boolean
): PhaseResult {
  return { ok: false, terminal, detail, state };
}

/**
 * A ready-timeout or still-building adopt error names the paid box that
 * is still building. Returns its VM id so the deploy phase can wait on
 * that exact box instead of failing the job (or buying a second one).
 * Any other error rethrows: it is a real failure, not a wait.
 */
function waitingVmIdFromError(err: unknown, adoptVmId: number | null): number | null {
  if (!(err instanceof Error)) return null;
  const ready = /VPS (\d+) not running after \d+ms/.exec(err.message);
  if (ready) return Number.parseInt(ready[1]!, 10);
  if (/while it was still building/.test(err.message)) {
    const adopt = /on VM (\d+)/.exec(err.message);
    if (adopt) return Number.parseInt(adopt[1]!, 10);
    return adoptVmId;
  }
  return null;
}

async function migrateTenantToFreshBoxBody(
  input: MigrateTenantToFreshBoxInput,
  deps: MigrateTenantDeps,
  opts: { chunked?: boolean } = {}
): Promise<MigrateOutcome> {
  const { businessId, vpsSize, requestedBy } = input;
  // Captured before the orchestrate callback, whose parameter is also named
  // `input` and does not carry this field.
  const adoptVmId = input.adoptVmId ?? null;
  const vmLookupRetryDelaysMs = input.vmLookupRetryDelaysMs ?? VM_LOOKUP_RETRY_DELAYS_MS;
  const nowMs = deps.nowMs ?? Date.now;
  /* c8 ignore next -- production defaults; tests inject */
  const record = deps.recordProgress ?? recordProvisioningProgress;
  const getMigrationStatus =
    deps.getLatestMigrationStatus ?? getLatestMigrationStatus;
  const getProvisioningStatus =
    deps.getLatestProvisioningStatus ?? getLatestProvisioningStatus;

  const biz = await deps.getBusiness(businessId);
  if (!biz) {
    return { ok: false, terminal: true, detail: "business not found" };
  }
  const fromSize = input.fromSize;
  const toSize = vpsSize;

  const guard = guardCandidate(biz);
  if (guard) {
    await deps.sendOpsEmail({
      phase: "failed",
      businessId,
      businessName: biz.name,
      requestedBy,
      fromSize,
      toSize,
      detail: guard
    });
    return { ok: false, terminal: true, detail: guard };
  }

  const tier = biz.tier;
  const sub = await deps.getSubscription(businessId);
  const activeSub = sub && sub.status === "active" ? sub : null;

  // The persisted state is authoritative for the old box: after deploy,
  // the business row already points at the NEW box, so the live row can
  // no longer name the old one. A fresh migration reads the live row.
  // Only a recent incomplete row may be adopted: a complete row belongs
  // to a finished migration and a stale row to an attempt the watchdog
  // stopped retrying, so a fresh start ignores both and builds its state
  // from the input and the live rows. A stale complete row therefore
  // never turns into a "migration already complete" no-op.
  const status = await getMigrationStatus(businessId);
  const rawPersisted = migrationStateFromStatus(status);
  const resumable = isResumableMigrationStatus(status, nowMs());
  const persisted = resumable ? rawPersisted : null;
  // A complete row is kept only for a watchdog resume, which no-ops on
  // it below; a fresh start ignores it and starts a new migration.
  let effectiveStatus: LatestMigrationStatus = resumable ? status : null;
  if (!resumable && input.resume && status?.phase === "migration_complete") {
    effectiveStatus = status;
  }
  const liveOldVmId =
    biz.hostinger_vps_id && /^\d+$/.test(biz.hostinger_vps_id)
      ? Number.parseInt(biz.hostinger_vps_id, 10)
      : null;
  const oldVmId = persisted?.oldVmId ?? liveOldVmId;

  // A stale incomplete row that already paid for a box must never be
  // silently started over: the paid box would be orphaned and a second
  // box bought. Tell ops which two boxes are involved and stop. A box
  // counts as paid when the row names it as the new box, as the box the
  // deploy is still waiting on (a still-building box lives only in
  // waitingVmId; newVmId is set only after deploy completes), or when
  // the business row was repointed away from the migration's old box:
  // acquireVps repoints it as soon as the box is bought, before any row
  // names the new box, so a pre-purchase row plus a repointed business
  // row proves a purchase happened.
  const paidVmId =
    rawPersisted?.newVmId ??
    rawPersisted?.waitingVmId ??
    (rawPersisted?.oldVmId != null &&
    liveOldVmId != null &&
    liveOldVmId !== rawPersisted.oldVmId
      ? liveOldVmId
      : null);
  if (
    status &&
    rawPersisted != null &&
    !resumable &&
    status.phase !== "migration_complete" &&
    paidVmId != null
  ) {
    const staleOldVmId = rawPersisted.oldVmId ?? liveOldVmId;
    const detail =
      `stale migration ${rawPersisted.migrationId} already paid for a box: ` +
      `old srv${staleOldVmId ?? "unknown"}, new srv${paidVmId} ` +
      `(last row ${status.updatedAt}); not starting over, ` +
      "old box left running + renewing";
    await deps.sendOpsEmail({
      phase: "failed",
      businessId,
      businessName: biz.name,
      requestedBy,
      fromSize,
      toSize,
      detail
    });
    return { ok: false, terminal: true, detail };
  }
  let oldBillingId: string | null =
    persisted?.oldBillingId ?? activeSub?.hostinger_billing_subscription_id ?? null;
  let oldVmIp: string | null = null;

  if (oldVmId !== null) {
    try {
      const vm = await readVirtualMachine(deps.hostinger, oldVmId, vmLookupRetryDelaysMs);
      oldVmIp = vm.ipv4?.[0]?.address ?? null;
      if (!oldBillingId && typeof vm.subscription_id === "string" && vm.subscription_id.length > 0) {
        oldBillingId = vm.subscription_id;
      }
    } catch (err) {
      logger.warn("term-renewal sweep: old VM lookup failed", { businessId, oldVmId, error: errMsg(err) });
    }
    if (!oldBillingId) {
      try {
        const subs = await deps.hostinger.listBillingSubscriptions();
        oldBillingId = subs.find((s) => s.resource_id === String(oldVmId))?.id ?? null;
      } catch (err) {
        logger.warn("term-renewal sweep: old billing list fallback failed", {
          businessId,
          oldVmId,
          error: errMsg(err)
        });
      }
    }
  }

  const economicsDetail = input.economicsDetail;

  const notify = async (phase: OpsHardwareMigrationInput["phase"], detail: string): Promise<void> => {
    await deps.sendOpsEmail({
      phase,
      businessId,
      businessName: biz.name,
      requestedBy,
      fromSize,
      toSize,
      detail
    });
  };

  // The migration's persisted state. A resume rebuilds it from the
  // newest migration row; a fresh migration builds it from the input
  // and the live rows, and the first phase row persists it.
  let state: MigrationState = persisted ?? {
    purpose: input.purpose,
    requestedBy,
    tier,
    vpsSize,
    billingPeriod: activeSub?.billing_period ?? null,
    hostingerTerm: input.hostingerTerm,
    oldVmId,
    oldBillingId,
    newVmId: null,
    newBillingId: null,
    orderId: null,
    backupPath: null,
    migrationId: migrationIdFor(input.purpose, input.budgetStartedAtMs),
    paidThroughAt: input.paidThroughAt,
    budgetStartedAtMs: input.budgetStartedAtMs,
    waitingVmId: null,
    restoreError: null,
    restoreFailedAt: null,
    decisionEmailSent: false
  };

  const startPhase = firstIncompletePhase(effectiveStatus);
  if (startPhase === null) {
    return { ok: true, terminal: true, detail: "migration already complete" };
  }

  // The recovery probe shared by the deploy and verify phases: it reads
  // the new box id off the business row (acquireVps repoints it when the
  // box is bought) and confirms deploy-completeness via progress, the
  // on-box exit file, or docker ps.
  /* c8 ignore next -- production default recover factory */
  const recover =
    deps.tryRecoverDeployCompleteNewBox ??
    /* c8 ignore next 12 -- production default recover + SSH probe */
    ((probeInput, probeDeps) =>
      tryRecoverDeployCompleteNewBox(probeInput, {
        ...probeDeps,
        remoteExec: async (args) => {
          const r = await sshExec(args);
          return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
        }
      }));
  const recoverProbe = async (): Promise<{
    vpsId: string;
    hostingerBillingSubscriptionId: string | null;
  } | null> => {
    if (oldVmId === null) return null;
    return recover(
      { businessId, oldVmId, progressNotBeforeMs: state.budgetStartedAtMs },
      {
        getBusiness: deps.getBusiness,
        getLatestProvisioningStatus: getProvisioningStatus,
        getVirtualMachine: (id) => readVirtualMachine(deps.hostinger, id, vmLookupRetryDelaysMs),
        getActiveVpsSshKey: deps.getActiveVpsSshKey
      }
    );
  };

  const renewLock = async (): Promise<boolean> => {
    /* c8 ignore next -- production default; tests inject */
    const renew = deps.renewVpsMigrationLock ?? renewVpsMigrationLock;
    try {
      const renewed = await renew(businessId, state.requestedBy);
      if (renewed) return true;
      // The lease lapsed (60-minute TTL) while the migration was between
      // ticks. Re-claim it under the same identity instead of running
      // unprotected: a second sweep could otherwise claim the tenant and
      // start a competing migration.
      const claimed = await deps.tryClaimVpsMigration(
        businessId,
        state.requestedBy,
        state.vpsSize
      );
      if (!claimed) {
        logger.warn("term-renewal sweep: migration lock held by another run; pausing", {
          businessId,
          requestedBy: state.requestedBy
        });
      }
      return claimed;
    } catch (err) {
      logger.warn("term-renewal sweep: migration lock renew failed (continuing)", {
        businessId,
        error: errMsg(err)
      });
      return true;
    }
  };

  const resolveVmIp = async (vmId: number): Promise<string | null> => {
    try {
      const vm = await readVirtualMachine(deps.hostinger, vmId, vmLookupRetryDelaysMs);
      return vm.ipv4?.[0]?.address ?? null;
    } catch {
      return null;
    }
  };

  const sendOwnerDecisionEmail = async (): Promise<boolean> => {
    const ownerEmail = biz.owner_email ?? null;
    if (!ownerEmail) {
      logger.warn("term-renewal sweep: no owner email for restore decision", { businessId });
      return false;
    }
    /* c8 ignore next -- production default; tests inject */
    const send = deps.sendOwnerDecisionEmail ?? defaultSendOwnerDecisionEmail;
    const subject = `Action needed: your move to a new server is paused (${biz.name})`;
    const text =
      `Hi,\n\nWe started moving ${biz.name} to a new server, but we could not confirm the data copy ` +
      `onto the new server, so we stopped before anything moved.\n\n` +
      `What is safe right now: your old server is still running, still has all your data, and is ` +
      `still set to renew. Nothing has moved and nothing has been switched off.\n\n` +
      `What we need from you: reply to this email with one of these choices.\n` +
      `1. Retry the move: we will try the data copy again and finish the move when it confirms.\n` +
      `2. Stay on the old server: we will leave everything exactly as it is and stop the move.\n\n` +
      `If you do nothing, the move stays paused and your old server keeps serving. ` +
      `Your backup is safe at ${state.backupPath ?? "the recorded backup"}.\n\n` +
      `New server: srv${state.newVmId!}. ` +
      `Old server: ${oldVmId != null ? `srv${oldVmId}` : "unknown"}.\n`;
    try {
      await send({ businessId, businessName: biz.name, ownerEmail, subject, text });
      return true;
    } catch (err) {
      logger.warn("term-renewal sweep: owner decision email failed", {
        businessId,
        error: errMsg(err)
      });
      return false;
    }
  };

  async function phaseDeploy(): Promise<PhaseResult> {
    // The started email goes out for a fresh migration even when the
    // guards below abort it: ops needs to see the attempt. A resume
    // never re-sends it. A stale row ignored above counts as fresh.
    if (effectiveStatus === null) {
      const flowLine =
        adoptVmId != null
          ? `Flow: snapshot → backup → adopt already-paid vm ${adoptVmId} → restore → old-box stop + auto-renew off + pool.`
          : "Flow: snapshot → backup → fresh term purchase → restore → old-box stop + auto-renew off + pool.";
      await notify(
        "started",
        `${economicsDetail} Old box: ${oldVmId !== null ? `srv${oldVmId}` : "none"} (${oldVmIp ?? "no IP"}). ` +
          flowLine
      );
    }

    // The old box must be reachable to back up. These guards run before
    // the job is enqueued, so there is no ledger row to mark: terminal.
    if (oldVmId === null || !oldVmIp) {
      const detail = "old VM has no resolvable IP: cannot backup; aborting (old box untouched, renew stays ON)";
      await notify("failed", detail);
      return phaseFailed(state, detail, true);
    }
    const oldBoxKey = await deps.getActiveVpsSshKey(String(oldVmId));
    if (!oldBoxKey || !oldBoxKey.private_key_pem) {
      const detail = `no active SSH key for old VM ${oldVmId}: aborting (old box untouched, renew stays ON)`;
      await notify("failed", detail);
      return phaseFailed(state, detail, true);
    }

    // Killed after provision returned but before the deploy row was
    // written: the box is already paid for and deploy-complete. Record
    // the row and move on; never provision again.
    if (state.newVmId != null) {
      await recordMigrationPhase(record, {
        businessId,
        row: "migration_deploy",
        state,
        message: `deploy complete (resumed; new srv${state.newVmId})`,
        status: "success"
      });
      return phaseOk(state, `deploy complete (resumed; new srv${state.newVmId})`);
    }

    // A box bought on an earlier tick is still building. Adopt that exact
    // box; the purchase must never run twice for one migration. The same
    // applies to the box the business row already points at: acquireVps
    // repoints it as soon as the box is bought, so a kill between the
    // purchase and the first deploy row leaves the business row naming a
    // box this migration bought. Adopt it instead of buying again; the
    // business row only differs from the persisted old box on a resume,
    // never on a fresh start (there the old box IS the business row).
    const businessRowVmId =
      state.newVmId == null &&
      oldVmId !== null &&
      liveOldVmId !== null &&
      liveOldVmId !== oldVmId
        ? liveOldVmId
        : null;
    const adoptTarget = state.waitingVmId ?? adoptVmId ?? businessRowVmId;

    // Where the dead attempt got to, from the orchestrator's own rows.
    // Deploy-complete means the box is already serving the stack; mid-deploy
    // (40-100%) means the detached deploy can be resumed in place.
    let latest: Awaited<ReturnType<typeof getProvisioningStatus>> = null;
    try {
      latest = await getProvisioningStatus(businessId);
    } catch (err) {
      logger.warn("term-renewal sweep: migration progress lookup failed", {
        businessId,
        error: errMsg(err)
      });
    }
    // Signup and earlier-migration rows are not this attempt's progress.
    // Only a row strictly newer than the budget start can mean deploy
    // already finished, or that a detached deploy can be resumed in place.
    let deployComplete = false;
    let midDeploy = false;
    if (
      latest != null &&
      provisioningProgressBelongsToMigration(latest, state.budgetStartedAtMs)
    ) {
      deployComplete =
        latest.phase === "complete" ||
        latest.phase === "deploy_client_complete" ||
        (latest.percent === 100 && latest.logStatus !== "error");
      midDeploy =
        latest.logStatus !== "error" && latest.percent >= 40 && latest.percent < 100;
    }

    const finishDeploy = async (box: {
      vpsId: string;
      hostingerBillingSubscriptionId: string | null;
    }): Promise<PhaseResult> => {
      const newVmId = Number.parseInt(box.vpsId, 10);
      // Hard refusal: the new box must never be the old box. The
      // pending-order poll guards against mistaking the tenant's live box
      // for a fresh VM, but this is the last line of defense: cutting
      // over onto the same id would stop the only live box and then
      // never-renew it.
      if (oldVmId !== null && newVmId === oldVmId) {
        const detail =
          `refusing cutover: the new box ${box.vpsId} is the tenant's current box ${oldVmId}; ` +
          "old box left running + renewing";
        await notify("failed", detail);
        await markMigrationJobFailed(deps, businessId, detail, input.purpose);
        return phaseFailed(state, detail, true);
      }
      const newVmIp = await resolveVmIp(newVmId);
      if (!newVmIp) {
        const detail =
          `cannot resolve new VM ${newVmId} IP: restore manually (tarball: ${state.backupPath ?? "unknown"}); ` +
          "old box left running + renewing";
        await notify("failed", detail);
        await markMigrationJobFailed(deps, businessId, detail, input.purpose);
        return phaseFailed(state, detail, true);
      }
      let newBillingId: string | null = box.hostingerBillingSubscriptionId;
      if (!newBillingId) {
        try {
          const vm = await readVirtualMachine(deps.hostinger, newVmId, vmLookupRetryDelaysMs);
          if (typeof vm.subscription_id === "string" && vm.subscription_id.length > 0) {
            newBillingId = vm.subscription_id;
          }
        } catch {
          /* fall through to the billing-list lookup */
        }
      }
      if (!newBillingId) {
        try {
          const subs = await deps.hostinger.listBillingSubscriptions();
          newBillingId = subs.find((s) => s.resource_id === String(newVmId))?.id ?? null;
        } catch {
          /* handled below: cutover repoints only when it has an id */
        }
      }
      state = { ...state, newVmId, newBillingId, waitingVmId: null };
      await recordMigrationPhase(record, {
        businessId,
        row: "migration_deploy",
        state,
        message: `deploy complete on new srv${newVmId}`,
        status: "success"
      });
      return phaseOk(state, `deploy complete on new srv${newVmId}`);
    };

    if (deployComplete && adoptTarget == null) {
      const recovered = await recoverProbe();
      if (recovered) return finishDeploy(recovered);
      const detail =
        "deploy progress shows complete but no deploy-complete box could be verified; " +
        "old box left running + renewing";
      await notify("failed", detail);
      await markMigrationJobFailed(deps, businessId, detail, input.purpose);
      return phaseFailed(state, detail, true);
    }

    if (midDeploy && adoptTarget == null) {
      /* c8 ignore next -- production default; tests inject */
      const resumeFn = deps.resumeMigrationDeploy ?? resumeMigrationDeploy;
      try {
        const resumed = await resumeFn({ businessId });
        return finishDeploy(resumed);
      } catch (err) {
        const detail = `deploy resume failed: ${errMsg(err)}: old box untouched and still renewing`;
        await notify("failed", detail);
        await markMigrationJobFailed(deps, businessId, detail, input.purpose);
        return phaseFailed(state, detail, true);
      }
    }

    // Fresh provision (or an adopt of the still-building box). The
    // "started" email already went out at the top of this phase.

    let backupPath: string | null = state.backupPath;
    if (adoptTarget == null) {
      try {
        await deps.hostinger.createSnapshot(oldVmId);
      } catch (err) {
        logger.warn("term-renewal sweep: snapshot failed (continuing)", {
          businessId,
          oldVmId,
          error: errMsg(err)
        });
      }
      try {
        const backup = await deps.backupBusinessData(
          { businessId, vpsHost: oldVmIp },
          { sshKeyLookup: async () => oldBoxKey }
        );
        backupPath = backup.storagePath;
      } catch (err) {
        const detail = `backup failed: ${errMsg(err)}: aborting (old box untouched, renew stays ON)`;
        await notify("failed", detail);
        return phaseFailed(state, detail, true);
      }
      state = { ...state, backupPath };
    }

    // Record the old-box identity BEFORE the purchase: acquireVps
    // repoints the business at the new box as soon as it is bought, so a
    // kill between the purchase and the first deploy row would otherwise
    // leave no migration row naming the old box, and a resume would
    // mistake the new box for the old one. The waiting row carries the
    // old ids, the budget start, the migration id and the paid-through
    // stamp; the deploy guards adopt the already-bought box from the
    // business row on resume.
    await recordMigrationPhase(record, {
      businessId,
      row: "migration_deploy_waiting",
      state,
      message: `deploy starting; old srv${oldVmId} recorded before purchase`
    });

    let jobOut: {
      hostingerBillingSubscriptionId: string | null;
      vpsId?: string;
      deploySucceeded?: boolean;
      readyWaitingVmId?: number;
    };
    try {
      /* c8 ignore start -- production ledger defaults; tests inject */
      const enqueue = deps.enqueueProvisioningJob ?? enqueueProvisioningJob;
      const runJob = deps.runProvisioningJob ?? runProvisioningJob;
      /* c8 ignore stop */
      await enqueue({
        businessId,
        tier,
        vpsSize,
        billingPeriod: activeSub?.billing_period ?? null,
        hostingerTerm: input.hostingerTerm,
        suppressOwnerNotify: true,
        skipPoolAdopt: true,
        purpose: input.purpose
      });
      jobOut = await runJob(
        {
          business_id: businessId,
          tier,
          vps_size: vpsSize,
          billing_period: activeSub?.billing_period ?? null,
          hostinger_term: input.hostingerTerm,
          suppress_owner_notify: true,
          skip_pool_adopt: true,
          purpose: input.purpose
        },
        {
          orchestrate: async (orchestrateInput) => {
            // The ready wait is bounded by the route budget, not the
            // provisioner's 25-minute default: the purchase/ready wait is
            // its own persisted phase that yields and resumes on the next
            // tick, so a slow Hostinger build (Scar Fairy: hours) must
            // never burn the sweep function to its cap. The lock wait runs
            // before the poll and is bounded by the same remaining budget,
            // so it cannot eat the whole window before the poll starts.
            // Reserve the minimum poll window: a wait that spends the
            // budget leaves the purchase a poll it cannot finish, so the
            // provisioner's floor would yield anyway. Capping here means
            // the wait gives up while a useful poll is still possible.
            const remainingBudgetMs = remainingDeployDeadlineMs(
              nowMs() - state.budgetStartedAtMs
            );
            const readyTimeoutMs = remainingBudgetMs;
            const purchaseLockWaitMs = Math.min(
              PURCHASE_LOCK_WAIT_MS,
              Math.max(0, remainingBudgetMs - MIN_POST_PURCHASE_POLL_MS)
            );
            try {
              const out = await deps.orchestrateProvisioning({
                businessId: orchestrateInput.businessId,
                tier: orchestrateInput.tier,
                vpsSize,
                billingPeriod: orchestrateInput.billingPeriod,
                hostingerTerm: orchestrateInput.hostingerTerm,
                skipPoolAdopt: true,
                adoptVmId: adoptTarget,
                suppressOwnerNotify: true,
                deployBudgetStartedAtMs: state.budgetStartedAtMs,
                readyTimeoutMs,
                purchaseLockWaitMs
              });
              return {
                hostingerBillingSubscriptionId: out.hostingerBillingSubscriptionId,
                vpsId: out.vpsId,
                deploySucceeded: out.deploySucceeded
              };
            } catch (err) {
              // A box bought but still building is unfinished, not broken:
              // hand its id back as a waiting sentinel instead of letting
              // runProvisioningJob mark the job failed. The deploy phase
              // records the wait and the next tick adopts the same box.
              const waitingVmId = waitingVmIdFromError(err, adoptTarget);
              if (waitingVmId != null) {
                return {
                  hostingerBillingSubscriptionId: null,
                  vpsId: "",
                  deploySucceeded: false,
                  readyWaitingVmId: waitingVmId
                };
              }
              throw err;
            }
          }
        } satisfies RunProvisioningJobDeps
      );
    } catch (err) {
      // A purchase-lock yield is not a failure: no purchase ran, so there
      // is nothing to adopt yet. Handle it like the readyWaiting sentinel
      // but with no VM id: record the wait, leave the job running (no
      // failed mark), and let the next tick retry the deploy phase.
      // Duck-typed, not instanceof: route bundles can load duplicate
      // module instances, so a yield thrown across the boundary carries
      // the name but not the class identity.
      if (isHostingerPurchaseLockYieldError(err)) {
        await recordMigrationPhase(record, {
          businessId,
          row: "migration_deploy_waiting",
          state,
          message: "waiting for another Hostinger purchase to finish; will retry automatically"
        });
        return phaseFailed(
          state,
          "waiting for another Hostinger purchase to finish; will retry automatically",
          false
        );
      }
      const recovered = await recoverProbe();
      if (recovered) {
        logger.warn(
          "term-renewal sweep: provision threw but new box looks deploy-complete; continuing cutover",
          { businessId, oldVmId, newVpsId: recovered.vpsId, error: errMsg(err) }
        );
        return finishDeploy(recovered);
      }
      const detail = `provisioning failed: ${errMsg(err)}: old box untouched and still renewing`;
      await notify("failed", detail);
      await markMigrationJobFailed(deps, businessId, detail, input.purpose);
      return phaseFailed(state, detail, true);
    }

    // The box was bought but is still building: persist the wait and yield.
    // The job stays running (no failed mark), the old box is untouched,
    // and the next tick adopts this exact VM id.
    if (jobOut.readyWaitingVmId != null) {
      state = { ...state, waitingVmId: jobOut.readyWaitingVmId };
      await recordMigrationPhase(record, {
        businessId,
        row: "migration_deploy_waiting",
        state,
        message: `new srv${jobOut.readyWaitingVmId} still building; waiting for the next tick`
      });
      return phaseFailed(
        state,
        `new srv${jobOut.readyWaitingVmId} still building; will resume on the next tick`,
        false
      );
    }
    if (!jobOut.vpsId) {
      const detail = "term-renewal provision returned no vpsId";
      const recovered = await recoverProbe();
      if (recovered) return finishDeploy(recovered);
      await notify("failed", detail);
      await markMigrationJobFailed(deps, businessId, detail, input.purpose);
      return phaseFailed(state, detail, true);
    }
    // orchestrate returns a normal result on a failed deploy (it records
    // deploy_failed, flips the tenant back online, and hands the box back).
    // Cutting over anyway would restore onto a box with no working stack and
    // then stop and never-renew the healthy old one. Refuse instead, and take
    // the same abort path as a provision failure: old box untouched.
    if (jobOut.deploySucceeded === false) {
      const detail =
        `deploy failed on new box ${jobOut.vpsId}: old box left running + renewing; ` +
        "new box left for the stuck-alert path";
      await notify("failed", detail);
      await markMigrationJobFailed(deps, businessId, detail, input.purpose);
      return phaseFailed(state, detail, true);
    }
    return finishDeploy({
      vpsId: jobOut.vpsId,
      hostingerBillingSubscriptionId: jobOut.hostingerBillingSubscriptionId
    });
  }

  async function phaseRestore(): Promise<PhaseResult> {
    const newVmId = state.newVmId;
    if (newVmId == null) {
      const detail = "restore called with no new VM recorded; aborting";
      await notify("failed", detail);
      return phaseFailed(state, detail, true);
    }
    const newVmIp = await resolveVmIp(newVmId);
    if (!newVmIp) {
      state = {
        ...state,
        restoreError: `cannot resolve new VM ${newVmId} IP`,
        restoreFailedAt: new Date(nowMs()).toISOString()
      };
      await recordMigrationPhase(record, {
        businessId,
        row: "migration_restore",
        state,
        message: `cannot resolve new VM ${newVmId} IP; restore will retry next tick`,
        status: "error"
      });
      return phaseFailed(
        state,
        `cannot resolve new VM ${newVmId} IP; restore will retry next tick`,
        false
      );
    }
    try {
      await deps.restoreBusinessData({ businessId, vpsHost: newVmIp });
    } catch (err) {
      // Restore cannot be confirmed: leave the old VM running and do NOT
      // touch its auto-renew. The migration stays in the restore phase
      // (job running, not failed) so the watchdog retries, and the owner
      // gets one actionable decision email.
      let emailSent = state.decisionEmailSent;
      if (!emailSent) emailSent = await sendOwnerDecisionEmail();
      state = {
        ...state,
        restoreError: errMsg(err),
        restoreFailedAt: new Date(nowMs()).toISOString(),
        decisionEmailSent: emailSent
      };
      const detail =
        `restore failed: ${errMsg(err)}: tarball safe at ${state.backupPath ?? "the recorded backup"}; ` +
        "the account already points at the new box, which does not have this data; " +
        "old box left running + renewing (it still has the live data)";
      await recordMigrationPhase(record, {
        businessId,
        row: "migration_restore",
        state,
        message: detail,
        status: "error"
      });
      await notify("failed", `${detail} Owner emailed for a decision; will retry next tick.`);
      return phaseFailed(state, detail, false);
    }
    state = { ...state, restoreError: null, restoreFailedAt: null };
    await recordMigrationPhase(record, {
      businessId,
      row: "migration_restore",
      state,
      message: `data restored onto new srv${newVmId}`,
      status: "success"
    });
    return phaseOk(state, `data restored onto new srv${newVmId}`);
  }

  async function phaseVerify(): Promise<PhaseResult> {
    const newVmId = state.newVmId;
    if (newVmId == null) {
      const detail = "verify called with no new VM recorded; aborting";
      await notify("failed", detail);
      return phaseFailed(state, detail, true);
    }
    const newVmIp = await resolveVmIp(newVmId);
    if (!newVmIp) {
      await recordMigrationPhase(record, {
        businessId,
        row: "migration_verify",
        state,
        message: `cannot resolve new VM ${newVmId} IP; verify will retry next tick`,
        status: "error"
      });
      return phaseFailed(
        state,
        `cannot resolve new VM ${newVmId} IP; verify will retry next tick`,
        false
      );
    }
    // The new box must be serving before anything about the old box
    // changes: the recovery probe confirms deploy-completeness via the
    // progress row, the on-box exit file, or docker ps.
    const probed = await recoverProbe();
    if (!probed || Number.parseInt(probed.vpsId, 10) !== newVmId) {
      const detail =
        `verify failed: new srv${newVmId} did not confirm serving; ` +
        "old box left running + renewing; will retry next tick";
      await recordMigrationPhase(record, {
        businessId,
        row: "migration_verify",
        state,
        message: detail,
        status: "error"
      });
      await notify("failed", detail);
      return phaseFailed(state, detail, false);
    }
    await recordMigrationPhase(record, {
      businessId,
      row: "migration_verify",
      state,
      message: `new srv${newVmId} confirmed serving`,
      status: "success"
    });
    return phaseOk(state, `new srv${newVmId} confirmed serving`);
  }

  async function phaseCutover(): Promise<PhaseResult> {
    const newVmId = state.newVmId;
    if (newVmId == null || oldVmId === null) {
      const detail = "cutover called with no new or old VM recorded; aborting";
      await notify("failed", detail);
      return phaseFailed(state, detail, true);
    }
    const newVmIp = await resolveVmIp(newVmId);
    if (!newVmIp) {
      await recordMigrationPhase(record, {
        businessId,
        row: "migration_cutover",
        state,
        message: `cannot resolve new VM ${newVmId} IP; cutover will retry next tick`,
        status: "error"
      });
      return phaseFailed(
        state,
        `cannot resolve new VM ${newVmId} IP; cutover will retry next tick`,
        false
      );
    }

    let newBillingId: string | null = state.newBillingId;
    if (!newBillingId) {
      try {
        const vm = await readVirtualMachine(deps.hostinger, newVmId, vmLookupRetryDelaysMs);
        if (typeof vm.subscription_id === "string" && vm.subscription_id.length > 0) {
          newBillingId = vm.subscription_id;
        }
      } catch {
        /* fall through to the billing-list lookup */
      }
    }
    if (!newBillingId) {
      try {
        const subs = await deps.hostinger.listBillingSubscriptions();
        newBillingId = subs.find((s) => s.resource_id === String(newVmId))?.id ?? null;
      } catch {
        /* handled below: cutover repoints only when it has an id */
      }
    }
    state = { ...state, newBillingId };

    // Billing repoint. A failure here blocks completion: the new box is
    // serving, the old box is still running and renewing, and the next
    // tick retries the same idempotent write.
    let billingRepointed = !activeSub;
    if (activeSub && newBillingId) {
      try {
        await deps.updateSubscription(activeSub.id, {
          hostinger_billing_subscription_id: newBillingId
        });
        billingRepointed = true;
      } catch (err) {
        logger.error("term-renewal sweep: billing repoint failed", { businessId, error: errMsg(err) });
      }
    }
    if (!billingRepointed) {
      const detail =
        `cutover done (new srv${newVmId} serving) but billing repoint failed: ` +
        "old box left RUNNING + RENEWING. Will retry next tick.";
      await recordMigrationPhase(record, {
        businessId,
        row: "migration_cutover",
        state,
        message: detail,
        status: "error"
      });
      await notify("failed", detail);
      return phaseFailed(state, detail, false);
    }

    let oldVmStopped = false;
    try {
      await deps.hostinger.stopVirtualMachine(oldVmId);
      oldVmStopped = true;
    } catch (err) {
      logger.warn("term-renewal sweep: old VM stop failed", { businessId, oldVmId, error: errMsg(err) });
    }

    // The old subscription's auto-renew comes off only now that the new
    // box is serving (verify passed). A failure blocks completion: leaving
    // two auto-renewing subscriptions for one tenant is the exact state
    // the billing-posture cron flags, so the migration retries instead of
    // completing past it.
    let oldBillingHandling = "billing-id-unknown-still-renewing";
    if (oldBillingId) {
      try {
        await deps.hostinger.disableBillingAutoRenewal(oldBillingId);
        oldBillingHandling = "auto-renew-disabled";
      } catch (err) {
        const detail =
          `cutover blocked: disabling auto-renew on old subscription ${oldBillingId} failed: ${errMsg(err)}; ` +
          "old box left RUNNING + RENEWING. Will retry next tick.";
        logger.error("term-renewal sweep: old billing auto-renew disable failed", {
          businessId,
          oldBillingId,
          error: errMsg(err)
        });
        await recordMigrationPhase(record, {
          businessId,
          row: "migration_cutover",
          state,
          message: detail,
          status: "error"
        });
        await notify("failed", detail);
        return phaseFailed(state, detail, false);
      }
    }

    // The tenant is off this box now, so its key row must stop counting as
    // active: fleet sweeps iterate every unrotated row and would keep SSHing
    // into it. Deliberately after the backup + restore above, which read the OLD
    // box's key, and before the pool release below, so a pooled box never
    // carries an active key belonging to its previous tenant (adoptVpsForBusiness
    // mints a fresh keypair when it finds none, which is the same path a
    // never-adopted pooled box takes). Non-fatal: a stale row is bookkeeping
    // noise, not a reason to fail a good cutover.
    /* c8 ignore next -- production default; tests inject */
    const retireKeys = deps.retireVpsSshKeysForVps ?? retireVpsSshKeysForVps;
    try {
      const retired = await retireKeys(String(oldVmId));
      logger.info("hardware migration: retired old box key rows", {
        businessId,
        requestedBy,
        oldVmId,
        retired
      });
    } catch (err) {
      logger.warn("hardware migration: old key-row retire failed (stale row left active)", {
        businessId,
        requestedBy,
        oldVmId,
        error: errMsg(err)
      });
    }

    let releasedPlan: VpsSize = vpsSize;
    try {
      const oldVm = await readVirtualMachine(deps.hostinger, oldVmId, vmLookupRetryDelaysMs);
      releasedPlan = vpsSizeFromHostingerPlan(oldVm.plan) ?? vpsSize;
    } catch (err) {
      logger.warn("term-renewal sweep: released-box plan lookup failed", {
        businessId,
        oldVmId,
        error: errMsg(err)
      });
    }

    // Pool + never_renew also block completion: a cutover that cannot
    // retire the old box must retry instead of leaving it adoptable and
    // renewing.
    let pooled = false;
    let neverRenewMarked = false;
    try {
      // Stamp the paid-through now rather than waiting for the daily
      // billing-posture cron to backfill it. claimAvailableVps treats a null
      // expiry as "unknown runway" and will hand the box to a new signup, so
      // a box pooled and claimed the same day would skip the 72h runway floor.
      // The persisted stamp wins: a watchdog cutover resumes long after
      // the sweep computed the stamp, so it must come from the persisted
      // state rather than the caller's input. The live billing-list lookup
      // below stays as the fallback.
      let expiresAt: string | null = state.paidThroughAt ?? input.paidThroughAt;
      if (!expiresAt && oldBillingId) {
        try {
          const subs = await deps.hostinger.listBillingSubscriptions();
          const oldSub = subs.find((s) => s.id === oldBillingId);
          expiresAt = oldSub ? paidThroughFromBillingSub(oldSub) : null;
        } catch {
          /* best-effort stamp; the posture cron backfills it */
        }
      }
      await deps.releaseVpsToPool({
        vmId: oldVmId,
        plan: releasedPlan,
        hostingerBillingSubscriptionId: oldBillingId,
        expiresAt,
        notes: `${requestedBy} of business ${businessId}; auto-renew off, never_renew`
      });
      pooled = true;
    } catch (err) {
      logger.error("term-renewal sweep: pool return failed", {
        businessId,
        oldVmId,
        error: errMsg(err)
      });
    }
    if (pooled) {
      try {
        await deps.markVpsNeverRenew(oldVmId);
        neverRenewMarked = true;
      } catch (err) {
        logger.error("term-renewal sweep: never_renew mark failed", {
          businessId,
          oldVmId,
          error: errMsg(err)
        });
      }
    }
    if (!pooled || !neverRenewMarked) {
      const detail =
        `cutover done (new srv${newVmId} serving) but old-box bookkeeping failed: ` +
        `pooled=${pooled}, never_renew=${neverRenewMarked}. ` +
        "Will retry next tick.";
      await recordMigrationPhase(record, {
        businessId,
        row: "migration_cutover",
        state,
        message: detail,
        status: "error"
      });
      await notify("failed", detail);
      return phaseFailed(state, detail, false);
    }

    const followUpParts: string[] = [];
    if (!oldVmStopped) {
      followUpParts.push(`old srv${oldVmId} stop failed (may still be running)`);
    }
    if (oldBillingHandling === "billing-id-unknown-still-renewing") {
      followUpParts.push(
        `old subscription (${oldBillingId ?? "id unknown"}) may still be renewing`
      );
    }
    const followUp = followUpParts.length > 0 ? ` FOLLOW-UP: ${followUpParts.join("; ")}.` : "";

    const detail =
      `New box: srv${newVmId} (${newVmIp}). Old srv${oldVmId}: ` +
      `stopped=${oldVmStopped}, billing=${oldBillingHandling}, pooled with never_renew.${followUp} ` +
      `Backup: ${state.backupPath ?? "unknown (resumed migration)"}.`;
    await recordMigrationPhase(record, {
      businessId,
      row: "migration_complete",
      state,
      message: detail,
      status: "success"
    });
    await notify("completed", detail);

    /* c8 ignore next -- production ledger default; tests inject */
    const markOutcome = deps.markProvisioningJobOutcome ?? markProvisioningJobOutcome;
    await markOutcome(businessId, "succeeded").catch((err: unknown) => {
      logger.warn("term-renewal sweep: markProvisioningJobOutcome(succeeded) failed", {
        businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    });

    logger.info("hardware migration complete", {
      businessId,
      purpose: input.purpose,
      requestedBy,
      vpsSize,
      oldVmId,
      newVmId,
      hostingerTerm: input.hostingerTerm,
      oldBillingHandling,
      oldVmStopped,
      neverRenewMarked
    });

    return { ok: true, terminal: true, detail, state };
  }

  // The phase driver: run each phase in order from the first incomplete
  // one, renewing the lease before each. Chunked mode stops after one
  // completed phase so each invocation stays well under the Vercel cap;
  // the watchdog's next tick runs the following phase. The loop only exits
  // via the cutover break below (a completed migration) or an early return
  // (a failed phase, a held lock, or a chunked yield).
  const ORDER: Exclude<MigrationPhase, "complete">[] = ["deploy", "restore", "verify", "cutover"];
  const runPhase = async (phase: Exclude<MigrationPhase, "complete">): Promise<PhaseResult> => {
    switch (phase) {
      case "deploy":
        return phaseDeploy();
      case "restore":
        return phaseRestore();
      case "verify":
        return phaseVerify();
      case "cutover":
        return phaseCutover();
    }
  };

  let phase: Exclude<MigrationPhase, "complete"> = startPhase;
  let lastDetail = "migration already complete";
  while (true) {
    const lockHeld = await renewLock();
    if (!lockHeld) {
      return {
        ok: false,
        terminal: false,
        detail: "migration lock held by another run; will retry next tick"
      };
    }
    const res = await runPhase(phase);
    state = res.state;
    if (!res.ok) {
      return { ok: false, terminal: res.terminal, detail: res.detail };
    }
    lastDetail = res.detail;
    if (phase === "cutover") break;
    if (opts.chunked) {
      const next = ORDER[ORDER.indexOf(phase) + 1]!;
      return {
        ok: false,
        terminal: false,
        detail: `migration_${phase} complete; ${next} resumes on the next tick`,
        phaseCompleted: phase
      };
    }
    phase = ORDER[ORDER.indexOf(phase) + 1]!;
  }
  return { ok: true, terminal: true, detail: lastDetail };
}

/**
 * Production default for the owner decision email: the actionable message
 * the owner gets when a restore cannot be confirmed. Best-effort by
 * design: an email failure never fails the migration itself.
 */
async function defaultSendOwnerDecisionEmail(input: {
  businessId: string;
  businessName: string;
  ownerEmail: string;
  subject: string;
  text: string;
}): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY ?? "";
  if (!apiKey) {
    logger.warn("term-renewal sweep: owner decision email skipped (no RESEND_API_KEY)", {
      businessId: input.businessId
    });
    return;
  }
  await sendOwnerEmail(apiKey, input.ownerEmail, input.subject, { text: input.text });
}
