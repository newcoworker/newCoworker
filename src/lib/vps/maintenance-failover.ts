/**
 * Automatic VPS failover. This runs ONLY when Hostinger reports the
 * tenant's VM as maintenance. A hung, stopped, or unreadable box stays
 * on the voice-bridge auto-recovery path and never reaches this module.
 *
 * One open failover per tenant. The original VM stays the home box.
 * A temp box is claimed from the adoption pool, or purchased when the
 * pool is empty and the spend cap plus the plan allowlist both allow it.
 * When maintenance ends and the home VM is running again, the tenant
 * moves back and the temp box returns to the pool.
 */

import { isVpsSize, type VpsSize } from "@/lib/vps/size";

const FAILOVER_MIN_STREAK = 2;
const FAILOVER_MAX_ATTEMPTS = 3;
const FAILOVER_COOLDOWN_MS = 30 * 60 * 1000;
const FAILOVER_MAX_PURCHASES = 1;
// The failover route's maxDuration is 30 minutes. The lease has to outlive
// that, or a purchase still running in after() is marked lost and its
// completion write no longer matches.
export const FAILOVER_LEASE_MS = 40 * 60 * 1000;
const FAILOVER_SWEEP_LIMIT = 3;
const FAILOVER_VERIFY_GRACE_MS = 30 * 60 * 1000;

const FAILOVER_PHASES = [
  "seek",
  "purchase",
  "adopt",
  "deploy_temp",
  "repoint",
  "verify",
  "active",
  "quiesce_temp",
  "deploy_home",
  "verify_home",
  "restore_temp",
  "restore_verify",
  "release",
  "completed",
  "failed"
] as const;

export type FailoverPhase = (typeof FAILOVER_PHASES)[number];

const FAILOVER_TERMINAL_PHASES: readonly FailoverPhase[] = ["completed", "failed"];

export type FailoverJobKind = "purchase" | "adopt" | "deploy_temp" | "quiesce_temp" | "deploy_home";

export type FailoverRow = {
  id: string;
  businessId: string;
  homeVmId: string;
  tempVmId: string | null;
  plan: string;
  phase: FailoverPhase;
  detail: string;
  attemptCount: number;
  purchaseCount: number;
  spendCents: number | null;
  lockedUntil: string | null;
  homeMediaOrigin: string | null;
  homeRouteOrigin: string | null;
  tempMediaOrigin: string | null;
  lastEmailStep: string | null;
  cooldownUntil: string | null;
  stepStartedAt: string | null;
  updatedAt: string;
};

export type FailoverCandidate = {
  businessId: string;
  vmId: string;
  vmState: string | null;
  streak: number | null;
  plan: string;
};

type FailoverEmail = { step: string; subject: string; text: string };

type FailoverAdvance = {
  row: FailoverRow;
  email: FailoverEmail | null;
  startJob: FailoverJobKind | null;
};

function isFailoverPhase(value: string): value is FailoverPhase {
  return (FAILOVER_PHASES as readonly string[]).includes(value);
}

export function failoverRowFromDb(raw: Record<string, unknown>): FailoverRow | null {
  const phase = typeof raw.phase === "string" ? raw.phase : "";
  if (!isFailoverPhase(phase)) return null;
  const id = typeof raw.id === "string" ? raw.id : "";
  const businessId = typeof raw.business_id === "string" ? raw.business_id : "";
  const homeVmId = typeof raw.home_vm_id === "string" ? raw.home_vm_id : "";
  const plan = typeof raw.plan === "string" ? raw.plan : "";
  if (!id || !businessId || !homeVmId || !plan) return null;
  return {
    id,
    businessId,
    homeVmId,
    tempVmId: typeof raw.temp_vm_id === "string" ? raw.temp_vm_id : null,
    plan,
    phase,
    detail: typeof raw.detail === "string" ? raw.detail : "",
    attemptCount: typeof raw.attempt_count === "number" ? raw.attempt_count : 0,
    purchaseCount: typeof raw.purchase_count === "number" ? raw.purchase_count : 0,
    spendCents: typeof raw.spend_cents === "number" ? raw.spend_cents : null,
    lockedUntil: typeof raw.locked_until === "string" ? raw.locked_until : null,
    homeMediaOrigin: typeof raw.home_media_origin === "string" ? raw.home_media_origin : null,
    homeRouteOrigin: typeof raw.home_route_origin === "string" ? raw.home_route_origin : null,
    tempMediaOrigin: typeof raw.temp_media_origin === "string" ? raw.temp_media_origin : null,
    lastEmailStep: typeof raw.last_email_step === "string" ? raw.last_email_step : null,
    cooldownUntil: typeof raw.cooldown_until === "string" ? raw.cooldown_until : null,
    stepStartedAt: typeof raw.step_started_at === "string" ? raw.step_started_at : null,
    updatedAt: typeof raw.updated_at === "string" ? raw.updated_at : new Date(0).toISOString()
  };
}

export function failoverRowToDb(row: FailoverRow): Record<string, unknown> {
  return {
    id: row.id,
    business_id: row.businessId,
    home_vm_id: row.homeVmId,
    temp_vm_id: row.tempVmId,
    plan: row.plan,
    phase: row.phase,
    detail: row.detail,
    attempt_count: row.attemptCount,
    purchase_count: row.purchaseCount,
    spend_cents: row.spendCents,
    locked_until: row.lockedUntil,
    home_media_origin: row.homeMediaOrigin,
    home_route_origin: row.homeRouteOrigin,
    temp_media_origin: row.tempMediaOrigin,
    last_email_step: row.lastEmailStep,
    cooldown_until: row.cooldownUntil,
    step_started_at: row.stepStartedAt,
    updated_at: row.updatedAt
  };
}

function isOpenFailoverPhase(phase: FailoverPhase): boolean {
  return !FAILOVER_TERMINAL_PHASES.includes(phase);
}

type FailoverTrigger =
  | { kind: "skip"; reason: "not_maintenance" | "observing" | "history_unread" | "migration_locked" | "no_vm" | "bad_plan" }
  | { kind: "open" }
  | { kind: "already_open" };

/**
 * Open a failover only for Hostinger maintenance after the stale streak.
 * Stopped, running, suspended, and unreadable states are recovery, not failover.
 */
function decideFailoverTrigger(args: {
  vmState: string | null;
  vmId: string;
  streak: number | null;
  hasOpenFailover: boolean;
  migrationLocked: boolean;
  plan: string;
}): FailoverTrigger {
  const state = (args.vmState ?? "").trim().toLowerCase();
  if (state !== "maintenance") return { kind: "skip", reason: "not_maintenance" };
  if (args.hasOpenFailover) return { kind: "already_open" };
  if (!args.vmId.trim()) return { kind: "skip", reason: "no_vm" };
  if (!isVpsSize(args.plan)) return { kind: "skip", reason: "bad_plan" };
  if (args.migrationLocked) return { kind: "skip", reason: "migration_locked" };
  if (args.streak === null) return { kind: "skip", reason: "history_unread" };
  if (args.streak < FAILOVER_MIN_STREAK) return { kind: "skip", reason: "observing" };
  return { kind: "open" };
}

type PurchaseDecision =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "cap_unconfigured"
        | "not_allowlisted"
        | "no_quote"
        | "over_purchase_cap"
        | "over_window_cap"
        | "purchase_cap";
    };

function decideFailoverPurchase(args: {
  plan: string;
  allowlistedPlans: readonly string[];
  quotedCents: number | null;
  maxPurchaseCents: number | null;
  windowCapCents: number | null;
  windowSpentCents: number;
  purchaseCount: number;
}): PurchaseDecision {
  if (args.purchaseCount >= FAILOVER_MAX_PURCHASES) return { ok: false, reason: "purchase_cap" };
  if (!args.allowlistedPlans.includes(args.plan)) return { ok: false, reason: "not_allowlisted" };
  if (args.maxPurchaseCents === null || args.maxPurchaseCents <= 0) {
    return { ok: false, reason: "cap_unconfigured" };
  }
  if (args.quotedCents === null || !Number.isFinite(args.quotedCents) || args.quotedCents < 0) {
    return { ok: false, reason: "no_quote" };
  }
  if (args.quotedCents > args.maxPurchaseCents) return { ok: false, reason: "over_purchase_cap" };
  const windowCap = args.windowCapCents ?? args.maxPurchaseCents;
  if (args.windowSpentCents + args.quotedCents > windowCap) {
    return { ok: false, reason: "over_window_cap" };
  }
  return { ok: true };
}

/**
 * Empty allowlist means "this tenant's own plan only".
 * An explicit list is the only set that may be purchased.
 * A missing or non-positive cap means do not purchase.
 */
export function parseFailoverSpendPolicy(
  env: { spendCapCents?: string | null; windowCapCents?: string | null; allowlistedPlans?: string | null },
  plan: string
): {
  maxPurchaseCents: number | null;
  windowCapCents: number | null;
  allowlistedPlans: string[];
} {
  const cap = parseCents(env.spendCapCents);
  const windowCap = parseCents(env.windowCapCents);
  const listed = (env.allowlistedPlans ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return {
    maxPurchaseCents: cap,
    windowCapCents: windowCap,
    allowlistedPlans: listed.length > 0 ? listed : [plan]
  };
}

function parseCents(raw: string | null | undefined): number | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  if (!Number.isFinite(value)) return null;
  return value;
}

export function quoteMonthlyPriceCents(
  catalog: readonly { id?: string; prices?: readonly { id?: string; price?: number; period?: number; period_unit?: string }[] }[],
  plan: VpsSize
): number | null {
  const itemId = `hostingercom-vps-${plan}-usd-1m`;
  for (const item of catalog) {
    for (const price of item.prices ?? []) {
      const monthly = price.period_unit === "month" && price.period === 1;
      const matches = price.id === itemId || item.id === itemId;
      if (monthly && matches && typeof price.price === "number" && Number.isFinite(price.price)) {
        return price.price;
      }
    }
  }
  return null;
}

/** A pooled box is healthy only when Hostinger says it is running. */
function isHealthyPoolVmState(state: string | null | undefined): boolean {
  return (state ?? "").trim().toLowerCase() === "running";
}

/** First running pool VM that is not the tenant's home box. */
export function chooseFailoverPoolVm(args: {
  homeVmId: string;
  candidates: readonly { vmId: string; state: string | null }[];
}): string | null {
  const home = args.homeVmId.trim();
  for (const candidate of args.candidates) {
    const vmId = candidate.vmId.trim();
    if (!vmId || vmId === home) continue;
    if (isHealthyPoolVmState(candidate.state)) return vmId;
  }
  return null;
}

/** Fail back only when maintenance has ended and the home VM is running. */
function homeReadyForFailback(state: string | null | undefined): boolean {
  return (state ?? "").trim().toLowerCase() === "running";
}

export function canReleaseTempBox(args: {
  businessId: string;
  homeVmId: string;
  tempVmId: string | null;
  assignedBusinessId: string | null;
}): boolean {
  const temp = (args.tempVmId ?? "").trim();
  if (!temp || temp === args.homeVmId.trim()) return false;
  return args.assignedBusinessId === args.businessId;
}

function failoverEmail(step: string, row: FailoverRow, detail: string): FailoverEmail {
  const home = row.homeVmId || "unknown";
  const temp = row.tempVmId || "none";
  return {
    step,
    subject: `VPS maintenance failover ${step}: ${row.businessId}`,
    text: [
      `Maintenance failover ${step} for tenant ${row.businessId}.`,
      `Home VM ${home}. Temp VM ${temp}.`,
      `Phase: ${row.phase}.`,
      `Detail: ${detail}.`
    ].join("\n")
  };
}

function withEmail(row: FailoverRow, step: string, detail: string): FailoverEmail | null {
  if (row.lastEmailStep === step) return null;
  row.lastEmailStep = step;
  return failoverEmail(step, row, detail);
}

function failStep(
  row: FailoverRow,
  nowMs: number,
  detail: string,
  cooldown = true
): FailoverAdvance {
  row.attemptCount += 1;
  row.cooldownUntil = cooldown ? new Date(nowMs + FAILOVER_COOLDOWN_MS).toISOString() : null;
  row.detail = detail.slice(0, 500);
  row.updatedAt = new Date(nowMs).toISOString();
  if (row.attemptCount >= FAILOVER_MAX_ATTEMPTS) {
    row.phase = "failed";
    const email = withEmail(row, "failed", detail);
    return { row, email, startJob: null };
  }
  const email = withEmail(row, `retry:${row.phase}`, detail);
  return { row, email, startJob: null };
}

function cooling(row: FailoverRow, nowMs: number): boolean {
  if (!row.cooldownUntil) return false;
  const until = Date.parse(row.cooldownUntil);
  return Number.isFinite(until) && nowMs < until;
}

type FailoverDeps = {
  claimPool: (args: { businessId: string; plan: string; excludeVmId: string }) => Promise<string | null>;
  policyFor: (plan: string) => {
    maxPurchaseCents: number | null;
    windowCapCents: number | null;
    allowlistedPlans: readonly string[];
  };
  quoteCents: (plan: string) => Promise<number | null>;
  windowSpentCents: () => Promise<number>;
  repointToTemp: (row: FailoverRow) => Promise<{
    origin: string;
    homeMedia: string | null;
    homeRoute: string | null;
  }>;
  restoreHomeRouting: (row: FailoverRow) => Promise<void>;
  heartbeatFreshSince: (businessId: string, sinceIso: string) => Promise<boolean>;
  readVmState: (vmId: string) => Promise<string | null>;
  releaseTemp: (row: FailoverRow) => Promise<{ ok: boolean; detail: string }>;
};

function jobReady(detail: string): boolean {
  return detail === "job:ready";
}

function jobFailed(detail: string): string | null {
  return detail.startsWith("job:failed:") ? detail.slice("job:failed:".length) : null;
}

function jobRunning(detail: string): boolean {
  return detail === "job:running";
}

/**
 * One step. Long work (purchase, adopt, redeploy) is NOT done here.
 * The caller starts that job after saving `job:running`.
 */
async function advanceFailover(
  row: FailoverRow,
  deps: FailoverDeps,
  nowMs: number
): Promise<FailoverAdvance> {
  if (jobRunning(row.detail)) {
    const started = Date.parse(row.stepStartedAt ?? "");
    if (Number.isFinite(started) && nowMs - started < FAILOVER_LEASE_MS) {
      return { row, email: null, startJob: null };
    }
    // The HTTP handler returned before the job wrote a result. Treat the
    // lease as lost so the next sweep can retry or stop, instead of
    // sitting on job:running forever.
    row.detail = "job:failed:job_lost";
  }
  if (cooling(row, nowMs)) return { row, email: null, startJob: null };

  const failed = jobFailed(row.detail);
  if (failed !== null) {
    const reverting =
      row.phase === "deploy_home" || row.phase === "quiesce_temp" || row.phase === "verify_home";
    row.detail = "";
    if (row.phase === "purchase") row.phase = row.tempVmId ? "deploy_temp" : "seek";
    // deploy_temp means routing never moved, so a running home VM releases
    // the temp box. A failed failback already cut over. restore_temp keeps
    // that box until its bridge is heartbeating again.
    if (reverting) row.phase = "restore_temp";
    const advanced = failStep(row, nowMs, failed, !reverting);
    if (reverting && advanced.row.phase !== "failed") {
      advanced.email = withEmail(row, "failback_reverted", failed);
    }
    return advanced;
  }

  if (jobReady(row.detail)) {
    const restoring = row.phase === "restore_temp";
    row.detail = "";
    // A successful temp redeploy during failback must not zero the attempt
    // cap, or a home VM that stays "running" with a dead bridge loops forever.
    const keepAttempts =
      restoring || row.phase === "quiesce_temp" || row.phase === "deploy_home";
    if (!keepAttempts) row.attemptCount = 0;
    row.cooldownUntil = null;
    row.stepStartedAt = new Date(nowMs).toISOString();
    if (row.phase === "purchase" || row.phase === "adopt") row.phase = "deploy_temp";
    else if (row.phase === "deploy_temp") row.phase = "repoint";
    else if (row.phase === "quiesce_temp") row.phase = "deploy_home";
    else if (row.phase === "deploy_home") row.phase = "verify_home";
    else if (restoring) return repoint(row, deps, nowMs, "restore_verify");
  }

  return stepPhase(row, deps, nowMs);
}

async function closeIfHomeRecovered(
  row: FailoverRow,
  deps: FailoverDeps,
  nowMs: number
): Promise<FailoverAdvance | null> {
  const beforeActive =
    row.phase === "seek" ||
    row.phase === "purchase" ||
    row.phase === "adopt" ||
    row.phase === "deploy_temp" ||
    row.phase === "repoint" ||
    row.phase === "verify";
  if (!beforeActive) return null;
  const state = await deps.readVmState(row.homeVmId);
  if (!homeReadyForFailback(state)) return null;
  // Routing already points at the temp box once we are waiting on its heartbeat.
  if (row.phase === "verify" && row.tempVmId) {
    row.phase = "quiesce_temp";
    const email = withEmail(row, "failback_started", `home state ${state}`);
    const job = beginJob(row, nowMs);
    job.email = email ?? job.email;
    return job;
  }
  if (row.tempVmId) {
    row.phase = "release";
    return release(row, deps, nowMs);
  }
  row.phase = "completed";
  row.detail = "home_recovered";
  row.updatedAt = new Date(nowMs).toISOString();
  const email = withEmail(row, "home_recovered", `home state ${state}`);
  return { row, email, startJob: null };
}

async function stepPhase(row: FailoverRow, deps: FailoverDeps, nowMs: number): Promise<FailoverAdvance> {
  const recovered = await closeIfHomeRecovered(row, deps, nowMs);
  if (recovered) return recovered;
  if (row.phase === "seek") return seek(row, deps, nowMs);
  if (
    row.phase === "purchase" ||
    row.phase === "adopt" ||
    row.phase === "deploy_temp" ||
    row.phase === "restore_temp" ||
    row.phase === "quiesce_temp" ||
    row.phase === "deploy_home"
  ) {
    return beginJob(row, nowMs);
  }
  if (row.phase === "repoint") return repoint(row, deps, nowMs);
  if (row.phase === "verify" || row.phase === "verify_home" || row.phase === "restore_verify") {
    return verify(row, deps, nowMs);
  }
  if (row.phase === "active") return watchHome(row, deps, nowMs);
  return release(row, deps, nowMs);
}

async function seek(row: FailoverRow, deps: FailoverDeps, nowMs: number): Promise<FailoverAdvance> {
  const claimed = await deps.claimPool({
    businessId: row.businessId,
    plan: row.plan,
    excludeVmId: row.homeVmId
  });
  if (claimed && claimed !== row.homeVmId) {
    row.tempVmId = claimed;
    row.phase = "adopt";
    const email = withEmail(row, "claimed_pool", `claimed ${claimed}`);
    const job = beginJob(row, nowMs);
    job.email = email ?? job.email;
    return job;
  }
  const quote = await deps.quoteCents(row.plan);
  const spent = await deps.windowSpentCents();
  const policy = deps.policyFor(row.plan);
  const decision = decideFailoverPurchase({
    plan: row.plan,
    allowlistedPlans: policy.allowlistedPlans,
    quotedCents: quote,
    maxPurchaseCents: policy.maxPurchaseCents,
    windowCapCents: policy.windowCapCents,
    windowSpentCents: spent,
    purchaseCount: row.purchaseCount
  });
  if (!decision.ok) {
    row.updatedAt = new Date(nowMs).toISOString();
    const email = withEmail(row, `purchase_blocked:${decision.reason}`, decision.reason);
    return { row, email, startJob: null };
  }
  row.phase = "purchase";
  row.stepStartedAt = new Date(nowMs).toISOString();
  row.updatedAt = row.stepStartedAt;
  return beginJob(row, nowMs);
}

function beginJob(row: FailoverRow, nowMs: number): FailoverAdvance {
  const kind: FailoverJobKind = row.phase === "restore_temp" ? "deploy_temp" : (row.phase as FailoverJobKind);
  if ((kind === "adopt" || kind === "deploy_temp" || kind === "quiesce_temp") && !row.tempVmId) {
    return failStep(row, nowMs, "missing_temp_vm");
  }
  if (kind === "purchase") row.purchaseCount = Math.max(row.purchaseCount, 1);
  row.detail = "job:running";
  row.stepStartedAt = new Date(nowMs).toISOString();
  row.updatedAt = row.stepStartedAt;
  const email = withEmail(row, `job:${kind}`, kind);
  return { row, email, startJob: kind };
}

async function repoint(
  row: FailoverRow,
  deps: FailoverDeps,
  nowMs: number,
  nextPhase: "verify" | "restore_verify" = "verify"
): Promise<FailoverAdvance> {
  try {
    const pointed = await deps.repointToTemp(row);
    row.homeMediaOrigin = row.homeMediaOrigin ?? pointed.homeMedia;
    row.homeRouteOrigin = row.homeRouteOrigin ?? pointed.homeRoute;
    row.tempMediaOrigin = pointed.origin || row.tempMediaOrigin;
    row.phase = nextPhase;
    row.stepStartedAt = new Date(nowMs).toISOString();
    row.updatedAt = row.stepStartedAt;
    if (nextPhase === "verify") row.attemptCount = 0;
    const email = withEmail(row, "repointed", pointed.origin || "tunnel hostname unchanged");
    return { row, email, startJob: null };
  } catch (err) {
    return failStep(row, nowMs, err instanceof Error && err.message ? err.message : "repoint_threw");
  }
}

async function verify(row: FailoverRow, deps: FailoverDeps, nowMs: number): Promise<FailoverAdvance> {
  const since = row.stepStartedAt ?? row.updatedAt;
  const fresh = await deps.heartbeatFreshSince(row.businessId, since);
  if (fresh) {
    if (row.phase === "verify_home") {
      row.phase = "release";
      return release(row, deps, nowMs);
    }
    const fromRestore = row.phase === "restore_verify";
    row.phase = "active";
    if (!fromRestore) row.attemptCount = 0;
    row.cooldownUntil = null;
    row.updatedAt = new Date(nowMs).toISOString();
    const email = withEmail(row, "active", "temp bridge heartbeated, home VM kept");
    return { row, email, startJob: null };
  }
  const started = Date.parse(since);
  if (Number.isFinite(started) && nowMs - started < FAILOVER_VERIFY_GRACE_MS) {
    return { row, email: null, startJob: null };
  }
  // Temp is already quiesced during verify_home. Staying here leaves both
  // bridges quiet. restore_temp is not a pre-cutover deploy: the next sweep
  // must redeploy that box even though Hostinger still says home is running.
  if (row.phase === "verify_home" || row.phase === "restore_verify") {
    row.phase = "restore_temp";
    const reverted = failStep(row, nowMs, "heartbeat_not_fresh", false);
    if (reverted.row.phase !== "failed") {
      reverted.email = withEmail(row, "failback_reverted", "heartbeat_not_fresh");
    }
    return reverted;
  }
  return failStep(row, nowMs, "heartbeat_not_fresh");
}

async function watchHome(row: FailoverRow, deps: FailoverDeps, nowMs: number): Promise<FailoverAdvance> {
  const state = await deps.readVmState(row.homeVmId);
  if (!homeReadyForFailback(state)) return { row, email: null, startJob: null };
  row.phase = "quiesce_temp";
  const email = withEmail(row, "failback_started", `home state ${state}`);
  const job = beginJob(row, nowMs);
  job.email = email ?? job.email;
  return job;
}

async function release(row: FailoverRow, deps: FailoverDeps, nowMs: number): Promise<FailoverAdvance> {
  try {
    await deps.restoreHomeRouting(row);
  } catch (err) {
    return failStep(row, nowMs, err instanceof Error && err.message ? err.message : "restore_routing_threw");
  }
  const released = await deps.releaseTemp(row);
  if (!released.ok) return failStep(row, nowMs, released.detail);
  row.phase = "completed";
  row.detail = released.detail;
  row.updatedAt = new Date(nowMs).toISOString();
  const email = withEmail(row, "returned_to_pool", released.detail);
  return { row, email, startJob: null };
}

/** Hostname for a failover purchase. The `nc-` prefix is what the fail-but-charge reconciler claims, so this box must not wear it. */
export function failoverPurchaseHostname(defaultHostname: string): string {
  const named = defaultHostname.trim();
  if (named.startsWith("nc-")) return `fo-${named.slice(3)}`;
  return named.length > 0 ? `fo-${named}` : "fo-temp.invalid";
}

export function applyReadyJob(
  row: FailoverRow,
  patch: { tempVmId?: string | null; spendCents?: number | null; origin?: string | null }
): FailoverRow {
  const next = { ...row, detail: "job:ready" };
  if (patch.tempVmId) next.tempVmId = patch.tempVmId;
  if (typeof patch.spendCents === "number") {
    next.spendCents = patch.spendCents;
    next.purchaseCount = Math.max(next.purchaseCount, 1);
  }
  if (patch.origin) next.tempMediaOrigin = patch.origin;
  return next;
}

export function applyFailedJob(row: FailoverRow, detail: string, chargedVmId: string | null): FailoverRow {
  const next = { ...row, detail: `job:failed:${detail.slice(0, 300)}` };
  if (chargedVmId && !next.tempVmId) {
    next.tempVmId = chargedVmId;
    next.purchaseCount = Math.max(next.purchaseCount, 1);
  }
  return next;
}

export type SweepOutcome = {
  businessId: string;
  phase: FailoverPhase | "skipped";
  reason: string;
  email: FailoverEmail | null;
  startJob: FailoverJobKind | null;
  row: FailoverRow | null;
};

export async function runFailoverSweep(args: {
  candidates: readonly FailoverCandidate[];
  openRows: readonly FailoverRow[];
  migrationLocked: (businessId: string) => Promise<boolean>;
  insertOpen: (candidate: FailoverCandidate) => Promise<FailoverRow | "conflict">;
  nowMs: number;
  deps: FailoverDeps;
}): Promise<SweepOutcome[]> {
  const outcomes: SweepOutcome[] = [];
  const openByBusiness = new Map(args.openRows.map((row) => [row.businessId, row]));
  for (const candidate of args.candidates) {
    const decision = decideFailoverTrigger({
      vmState: candidate.vmState,
      streak: candidate.streak,
      hasOpenFailover: openByBusiness.has(candidate.businessId),
      migrationLocked: await args.migrationLocked(candidate.businessId),
      plan: candidate.plan,
      vmId: candidate.vmId
    });
    if (decision.kind === "skip") {
      outcomes.push({
        businessId: candidate.businessId,
        phase: "skipped",
        reason: decision.reason,
        email: null,
        startJob: null,
        row: null
      });
      continue;
    }
    if (decision.kind === "already_open") continue;
    const inserted = await args.insertOpen(candidate);
    if (inserted === "conflict") continue;
    inserted.lastEmailStep = "opened";
    openByBusiness.set(candidate.businessId, inserted);
    outcomes.push({
      businessId: candidate.businessId,
      phase: inserted.phase,
      reason: "opened",
      email: failoverEmail("opened", inserted, "Hostinger maintenance"),
      startJob: null,
      row: inserted
    });
  }

  let advanced = 0;
  for (const row of openByBusiness.values()) {
    if (advanced >= FAILOVER_SWEEP_LIMIT) break;
    if (!isOpenFailoverPhase(row.phase)) continue;
    const working = { ...row };
    const step = await advanceFailover(working, args.deps, args.nowMs);
    outcomes.push({
      businessId: working.businessId,
      phase: step.row.phase,
      reason: step.startJob ?? (step.row.detail || step.row.phase),
      email: step.email,
      startJob: step.startJob,
      row: step.row
    });
    advanced += 1;
  }
  return outcomes;
}
