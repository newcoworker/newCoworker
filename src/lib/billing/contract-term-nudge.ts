/**
 * Daily sweep: one polite email to annual/biennial owners with contract
 * auto-renew OFF, 5 business days before term end (rollover to month-to-month).
 *
 * Idempotence within one term: `contract_term_nudge_sent_at` is stamped
 * BEFORE the send, so an overlapping tick or a crash mid-send can never
 * double-email. Prefer a missed nudge over a duplicate.
 *
 * The stamp is per prepaid term, not forever on the row. Auto-renew keeps
 * the same subscription and only advances the Stripe period, so a stamp
 * left from term 1 would hide the warning for term 2. When that period
 * becomes the next 12/24-month term, `contractTermNudgeRenewalClear` puts
 * the stamp back to null. A month-to-month rollover does not. "Start a
 * new contract" inserts a new row, which is born with a null stamp. A
 * resubscribe reuses the canceled row and clears the stamp in that write,
 * because cancel has already nulled the period cache the webhook compares.
 *
 * That renewal-path clear is best effort, so the sweep does not depend on it.
 * The stamp can outlive its term when something else advances the cached
 * Stripe period first (the voice quota JIT refresh in
 * `supabase/functions/_shared/voice_reserve.ts` rewrites the period cache
 * without touching the stamp, and a later webhook then sees no advance), or
 * when the previous period was nulled by a cancel before a paid reinstate.
 * So the sweep treats a stamp as spent only for the term it was written in:
 * a stamp earlier than the current prepaid period's start belongs to a
 * previous term and no longer blocks (`contractTermNudgeStampSpent`). The
 * claim is a compare-and-set on the stamp value that was read, so two
 * overlapping passes still produce one email per term.
 *
 * `contract_auto_renew` is NOT taken at face value. A term row can legitimately
 * point at a CANCELED Stripe subscription: when a Hostinger order fails-but-
 * charges, the recovery adopts the already-paid box and keeps the canceled
 * Stripe object, because the payment is real and only the object cannot renew
 * (see docs/tenants/amy-laidlaw-real-estate.md). Such a contract cannot
 * auto-renew whatever the flag says, and trusting the flag silently denied the
 * owner the one warning they get before the term lapses. So a `true` flag is
 * verified against Stripe before it suppresses the nudge.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { getBusiness } from "@/lib/db/businesses";
import { isCommitmentElapsed } from "@/lib/db/subscriptions";
import { getStripe } from "@/lib/stripe/client";
import { subtractBusinessDays } from "@/lib/datetime/business-days";
import { sendOwnerEmail } from "@/lib/email/client";
import { buildContractTermNudgeEmail } from "@/lib/email/templates/contract-term-nudge";
import { resolveOwnerUiLocaleForEmail } from "@/lib/i18n/owner-locale";
import type { BillingPeriod, PlanTier } from "@/lib/plans/tier";
import { logger } from "@/lib/logger";
import type { MembershipDiscountState } from "@/lib/billing/membership-discount";
import { withSignupPromos, type SignupPromoInput } from "@/lib/billing/signup-promo";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** How far ahead of period_end the scan looks (covers 5 biz days + weekend slack). */
export const CONTRACT_TERM_NUDGE_SCAN_DAYS = 10;

/** Lead time before period end, in business days. */
export const CONTRACT_TERM_NUDGE_BUSINESS_DAYS = 5;

/** Per-pass ceiling so one busy day cannot starve the rest of the fleet. */
export const CONTRACT_TERM_NUDGE_BATCH_LIMIT = 200;

export type ContractTermNudgeCandidate = {
  id: string;
  business_id: string;
  tier: PlanTier;
  status: string;
  billing_period: BillingPeriod | null;
  cancel_at_period_end: boolean;
  billing_paused: boolean;
  contract_auto_renew: boolean;
  stripe_subscription_id: string | null;
  renewal_at: string | null;
  stripe_current_period_start: string | null;
  stripe_current_period_end: string | null;
  contract_term_nudge_sent_at: string | null;
  signup_promo?: SignupPromoInput | null;
} & Partial<MembershipDiscountState>;

const COLUMNS =
  "id,business_id,tier,status,billing_period,cancel_at_period_end,billing_paused," +
  "contract_auto_renew,stripe_subscription_id,renewal_at," +
  "stripe_current_period_start,stripe_current_period_end," +
  "contract_term_nudge_sent_at,discount_coupon_id,discount_name,discount_percent_off," +
  "discount_amount_off_cents,discount_duration,discount_duration_in_months," +
  "discount_started_at,discount_ends_at";

export type ContractTermNudgeSweepDeps = {
  client?: SupabaseClient;
  sendEmail?: typeof sendOwnerEmail;
  resolveLocale?: typeof resolveOwnerUiLocaleForEmail;
  getBusinessRow?: typeof getBusiness;
  now?: () => Date;
  siteUrl?: string;
  resendApiKey?: string | null;
  /**
   * Resolves whether a `contract_auto_renew: true` row can actually renew,
   * i.e. whether its Stripe subscription is still live. Injected in tests.
   */
  autoRenewIsLive?: (stripeSubscriptionId: string | null) => Promise<boolean>;
};

export type ContractTermNudgeSweepResult = {
  scanned: number;
  sent: number;
  skipped: number;
  errors: Array<{ subscriptionId: string; message: string }>;
};

function isTermPeriod(
  period: BillingPeriod | null
): period is Exclude<BillingPeriod, "monthly"> {
  return period === "annual" || period === "biennial";
}

/**
 * Rows that will never become eligible. Stamp them so they leave the partial
 * index. Temporary states (paused, cancel-at-period-end, not-yet-in-window)
 * stay unstamped so a later pass can still send.
 */
export function shouldRetireContractTermNudgeCandidate(
  row: ContractTermNudgeCandidate,
  now: Date
): boolean {
  if (row.tier !== "starter" && row.tier !== "standard") return true;
  if (!isTermPeriod(row.billing_period)) return true;
  if (isCommitmentElapsed(row, now)) return true;
  return false;
}

/**
 * A Stripe billing period at most this long is month-to-month rollover, not
 * a new prepaid term. Same bound `isCommitmentElapsed` uses.
 */
const MONTHLY_PERIOD_MAX_MS = 32 * 24 * 60 * 60 * 1000;

/**
 * Stripe's next period starts at the previous end, sometimes a few seconds
 * off. An hour covers that skew and still rejects an in-term edit, whose
 * start sits months earlier.
 */
const TERM_BOUNDARY_SLACK_MS = 60 * 60 * 1000;

/**
 * True when a new prepaid term has started on this same row, so the
 * term-ending nudge stamp from the previous term must be cleared.
 *
 * Auto-renew does not insert a row and does not advance `renewal_at`. The
 * signal is the Stripe period: the new period begins at the old period's
 * end (within an hour) and is longer than a month. A webhook retry of the
 * same period, an in-term end-date edit, and the month-to-month rollover
 * all return false so we do not email twice for one term.
 */
function shouldClearContractTermNudgeForNewTerm(input: {
  nudgeSentAt: string | null | undefined;
  previousPeriodEnd: string | null | undefined;
  nextPeriodStart: string | null | undefined;
  nextPeriodEnd: string | null | undefined;
}): boolean {
  if (!input.nudgeSentAt) return false;
  if (!input.previousPeriodEnd || !input.nextPeriodStart || !input.nextPeriodEnd) return false;
  const prevEnd = Date.parse(input.previousPeriodEnd);
  const nextStart = Date.parse(input.nextPeriodStart);
  const nextEnd = Date.parse(input.nextPeriodEnd);
  if (!Number.isFinite(prevEnd) || !Number.isFinite(nextStart) || !Number.isFinite(nextEnd)) {
    return false;
  }
  if (nextStart + TERM_BOUNDARY_SLACK_MS < prevEnd) return false;
  if (nextEnd - nextStart <= MONTHLY_PERIOD_MAX_MS) return false;
  return true;
}

/**
 * Patch fragment for the subscription mirror. Empty unless the incoming
 * Stripe period is a new prepaid term and this row still carries a stamp.
 */
export function contractTermNudgeRenewalClear(
  existing: {
    contract_term_nudge_sent_at?: string | null;
    stripe_current_period_end?: string | null;
  },
  nextPeriod: {
    stripe_current_period_start?: string | null;
    stripe_current_period_end?: string | null;
  }
): { contract_term_nudge_sent_at: null } | Record<string, never> {
  if (
    !shouldClearContractTermNudgeForNewTerm({
      nudgeSentAt: existing.contract_term_nudge_sent_at,
      previousPeriodEnd: existing.stripe_current_period_end,
      nextPeriodStart: nextPeriod.stripe_current_period_start,
      nextPeriodEnd: nextPeriod.stripe_current_period_end
    })
  ) {
    return {};
  }
  return { contract_term_nudge_sent_at: null };
}

/**
 * True when the row's nudge stamp was written during the CURRENT prepaid
 * term, so it must keep blocking the nudge.
 *
 * A stamp written before the current Stripe period started belongs to an
 * earlier term. This is the same boundary rule as
 * `shouldClearContractTermNudgeForNewTerm`, applied at read time instead of
 * relying on a renewal write having cleared the stamp:
 * - no stamp: not spent;
 * - current period is month-to-month (the rollover after a term we already
 *   warned about), or has no readable start: spent, never re-armed;
 * - otherwise spent only if the stamp is at or after the period start
 *   (minus the one-hour boundary slack).
 */
function contractTermNudgeStampSpent(row: {
  contract_term_nudge_sent_at?: string | null;
  stripe_current_period_start?: string | null;
  stripe_current_period_end?: string | null;
}): boolean {
  if (!row.contract_term_nudge_sent_at) return false;
  if (!row.stripe_current_period_start || !row.stripe_current_period_end) return true;
  const stamp = Date.parse(row.contract_term_nudge_sent_at);
  const start = Date.parse(row.stripe_current_period_start);
  const end = Date.parse(row.stripe_current_period_end);
  if (!Number.isFinite(stamp) || !Number.isFinite(start) || !Number.isFinite(end)) return true;
  if (end - start <= MONTHLY_PERIOD_MAX_MS) return true;
  return stamp + TERM_BOUNDARY_SLACK_MS >= start;
}

/** Eligible when now is inside [periodEnd - 5 business days, periodEnd). */
export function isContractTermNudgeDue(periodEndAt: string, now: Date): boolean {
  const periodEndMs = Date.parse(periodEndAt);
  if (!Number.isFinite(periodEndMs)) return false;
  const nowMs = now.getTime();
  if (nowMs >= periodEndMs) return false;
  const windowStart = subtractBusinessDays(new Date(periodEndMs), CONTRACT_TERM_NUDGE_BUSINESS_DAYS);
  return nowMs >= windowStart.getTime();
}

export function isContractTermNudgeCandidate(
  row: ContractTermNudgeCandidate,
  now: Date,
  /**
   * Whether this contract will REALLY auto-renew. Defaults to the stored flag;
   * the sweep passes a Stripe-verified value so a flag left `true` on a row
   * whose subscription is canceled cannot suppress the nudge.
   */
  effectiveAutoRenew: boolean = row.contract_auto_renew
): boolean {
  if (!isTermPeriod(row.billing_period)) return false;
  if (row.status !== "active") return false;
  if (effectiveAutoRenew) return false;
  if (row.cancel_at_period_end) return false;
  if (row.billing_paused) return false;
  if (contractTermNudgeStampSpent(row)) return false;
  if (row.tier !== "starter" && row.tier !== "standard") return false;
  if (!row.stripe_current_period_end) return false;
  if (isCommitmentElapsed(row, now)) return false;
  return isContractTermNudgeDue(row.stripe_current_period_end, now);
}

async function loadCandidates(
  db: SupabaseClient,
  now: Date
): Promise<ContractTermNudgeCandidate[]> {
  const nowIso = now.toISOString();
  const scanEnd = new Date(now.getTime() + CONTRACT_TERM_NUDGE_SCAN_DAYS * 24 * 60 * 60 * 1000);
  // Stamped rows are loaded too: a stamp from a previous term must not hide
  // this term's nudge. contractTermNudgeStampSpent decides per row. Because
  // stamped rows now share the scan, read it in pages of
  // CONTRACT_TERM_NUDGE_BATCH_LIMIT until a short page, so stamped rows with
  // earlier period ends can never push an eligible row past a single limit.
  const rows: ContractTermNudgeCandidate[] = [];
  for (let from = 0; ; from += CONTRACT_TERM_NUDGE_BATCH_LIMIT) {
    const { data, error } = await db
      .from("subscriptions")
      .select(COLUMNS)
      .in("billing_period", ["annual", "biennial"])
      .eq("status", "active")
      .gt("stripe_current_period_end", nowIso)
      .lte("stripe_current_period_end", scanEnd.toISOString())
      .order("stripe_current_period_end", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + CONTRACT_TERM_NUDGE_BATCH_LIMIT - 1);
    if (error) throw new Error(`loadContractTermNudgeCandidates: ${error.message}`);
    const page = (data ?? []) as unknown as ContractTermNudgeCandidate[];
    rows.push(...page);
    if (page.length < CONTRACT_TERM_NUDGE_BATCH_LIMIT) break;
  }
  return rows;
}

/**
 * Claim the nudge stamp. Returns true only if this caller won the race.
 */
export async function claimContractTermNudge(
  db: SupabaseClient,
  subscriptionId: string,
  sentAt: Date,
  /**
   * The stamp value read for this row. The claim only lands if the column
   * still holds exactly that value, so a previous term's stamp can be
   * replaced while a concurrent pass that already re-stamped it wins alone.
   * Defaults to null (claim only an unstamped row).
   */
  observedStamp: string | null = null
): Promise<boolean> {
  const base = db
    .from("subscriptions")
    .update({ contract_term_nudge_sent_at: sentAt.toISOString() })
    .eq("id", subscriptionId);
  const guarded =
    observedStamp === null
      ? base.is("contract_term_nudge_sent_at", null)
      : base.eq("contract_term_nudge_sent_at", observedStamp);
  const { data, error } = await guarded.select("id").maybeSingle();
  if (error) throw new Error(`claimContractTermNudge: ${error.message}`);
  return data !== null;
}

/**
 * Can this contract actually auto-renew? Only if its Stripe subscription is
 * still live. A row with no subscription id, a subscription Stripe no longer
 * has, or a canceled one cannot renew, so its `contract_auto_renew: true` is
 * stale bookkeeping rather than a live instruction.
 *
 * Throws on a Stripe transport error rather than guessing: the caller records
 * it and leaves the row unstamped so the next daily pass retries, which keeps
 * a Stripe outage from either sending a wrong email or burning the one nudge.
 */
async function autoRenewIsLiveInStripe(
  stripeSubscriptionId: string | null
): Promise<boolean> {
  if (!stripeSubscriptionId) return false;
  const stripe = getStripe();
  try {
    const sub = await stripe.subscriptions.retrieve(stripeSubscriptionId);
    return sub.status !== "canceled";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/No such subscription|resource_missing/i.test(message)) return false;
    throw err;
  }
}

export async function sweepContractTermNudges(
  deps: ContractTermNudgeSweepDeps = {}
): Promise<ContractTermNudgeSweepResult> {
  /* c8 ignore start -- production defaults; unit tests inject deps */
  const db = deps.client ?? (await createSupabaseServiceClient());
  const send = deps.sendEmail ?? sendOwnerEmail;
  const resolveLocale = deps.resolveLocale ?? resolveOwnerUiLocaleForEmail;
  const getBusinessRow = deps.getBusinessRow ?? getBusiness;
  const autoRenewIsLive = deps.autoRenewIsLive ?? autoRenewIsLiveInStripe;
  /* c8 ignore stop */
  const now = (deps.now ?? (() => new Date()))();
  const siteUrl = (deps.siteUrl ?? process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(
    /\/$/,
    ""
  );
  const apiKey =
    deps.resendApiKey !== undefined ? deps.resendApiKey : (process.env.RESEND_API_KEY ?? null);

  const result: ContractTermNudgeSweepResult = {
    scanned: 0,
    sent: 0,
    skipped: 0,
    errors: []
  };

  const loaded = await loadCandidates(db, now);
  result.scanned = loaded.length;

  if (!apiKey) {
    logger.warn("contract-term-nudge: RESEND_API_KEY missing; skipping sends", {
      scanned: loaded.length
    });
    result.skipped = loaded.length;
    return result;
  }

  // Rows whose stamp was written in this term can never send today. Drop them
  // before the signup-promo lookup, which sends one `.in()` over every
  // business id, so stamped rows that share the paged scan cannot bloat it.
  const actionable = loaded.filter(
    (row) => !row.contract_term_nudge_sent_at || !contractTermNudgeStampSpent(row)
  );
  result.skipped += loaded.length - actionable.length;
  const rows = await withSignupPromos(actionable, db);

  for (const row of rows) {
    try {
      // Check every condition EXCEPT auto-renew first, so the Stripe probe
      // below runs only for rows that would otherwise be emailed today.
      if (!isContractTermNudgeCandidate(row, now, false)) {
        // Only an unstamped row needs retiring. A row stamped in an earlier
        // term is already out of the way for this term, and rewriting it
        // daily would only churn the row.
        if (!row.contract_term_nudge_sent_at && shouldRetireContractTermNudgeCandidate(row, now)) {
          await claimContractTermNudge(db, row.id, now);
        }
        result.skipped += 1;
        continue;
      }

      // The flag suppresses the nudge only when Stripe agrees the
      // subscription can still renew. A throw here lands in the catch below:
      // the row is recorded as an error and left unstamped for the next pass.
      if (row.contract_auto_renew && (await autoRenewIsLive(row.stripe_subscription_id))) {
        result.skipped += 1;
        continue;
      }

      const business = await getBusinessRow(row.business_id, db);
      const toEmail = business?.owner_email?.trim() ?? "";
      if (!toEmail) {
        result.skipped += 1;
        logger.warn("contract-term-nudge: no owner email", {
          subscriptionId: row.id,
          businessId: row.business_id
        });
        continue;
      }

      const claimed = await claimContractTermNudge(db, row.id, now, row.contract_term_nudge_sent_at);
      if (!claimed) {
        result.skipped += 1;
        continue;
      }

      const locale = await resolveLocale(toEmail);
      const billingPeriod = row.billing_period as Exclude<BillingPeriod, "monthly">;
      const email = buildContractTermNudgeEmail({
        tier: row.tier as "starter" | "standard",
        billingPeriod,
        periodEndAt: row.stripe_current_period_end!,
        periodStartAt: row.stripe_current_period_start,
        recipientEmail: toEmail,
        siteUrl,
        locale,
        promo: row.signup_promo,
        discount: row,
        now
      });
      const messageId = await send(apiKey, toEmail, email.subject, {
        text: email.text,
        html: email.html
      });
      if (!messageId) {
        logger.warn("contract-term-nudge: send returned no message id", {
          subscriptionId: row.id,
          toEmail
        });
      }
      result.sent += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      result.errors.push({ subscriptionId: row.id, message });
      logger.error("contract-term-nudge: row failed", {
        subscriptionId: row.id,
        error: message
      });
    }
  }

  return result;
}
