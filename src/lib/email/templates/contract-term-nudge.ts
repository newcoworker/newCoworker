/**
 * Transactional email: pre-term contract rollover nudge (Shape B).
 *
 * Sent once by the daily contract-term-nudge sweep, 5 business days before
 * term end, for annual/biennial owners with contract auto-renew OFF.
 *
 * Keep this file deterministic and input-pure: no DB reads, no Date.now(),
 * no env lookups.
 */

import { buildBrandedEmailHtml } from "@/lib/email/branded-html";
import type { BillingPeriod, PlanTier } from "@/lib/plans/tier";
import { getCommitmentMonths, getPeriodPricing } from "@/lib/plans/tier";
import { formatPriceCents } from "@/lib/pricing";
import type { AppLocale } from "@/i18n/routing";
import { defaultLocale } from "@/i18n/routing";
import { emailDate, emailMessagesForLocale, fmtEmail } from "@/lib/i18n/email-copy";
import { ratePerMonthDisplay } from "@/lib/email/templates/monthly-intro-nudge";
import type { MembershipDiscountState } from "@/lib/billing/membership-discount";
import { contractNudgeRates, type SignupPromoInput } from "@/lib/billing/signup-promo";

export type ContractTermNudgeInput = {
  tier: Exclude<PlanTier, "enterprise">;
  billingPeriod: Exclude<BillingPeriod, "monthly">;
  /** ISO timestamp of stripe_current_period_end (term end). */
  periodEndAt: string;
  recipientEmail: string;
  /** App origin without trailing slash. */
  siteUrl: string;
  timeZone?: string;
  locale?: AppLocale;
  /** See MonthlyIntroNudgeInput. Absent means catalog rates. */
  promo?: SignupPromoInput | null;
  discount?: Partial<MembershipDiscountState> | null;
  now?: Date;
  periodStartAt?: string | null;
};

export type ContractTermNudgeEmail = {
  subject: string;
  text: string;
  html: string;
};

export function contractTermNudgeAmounts(
  tier: Exclude<PlanTier, "enterprise">,
  billingPeriod: Exclude<BillingPeriod, "monthly">,
  quote?: {
    promo?: SignupPromoInput | null;
    discount?: Partial<MembershipDiscountState> | null;
    now: Date;
    nextInvoiceAt: Date;
    periodStartAt?: string | null;
    periodEndAt?: string | null;
  }
): {
  term: string;
  contractRate: string;
  contractTotal: string;
  renewalRate: string;
  /** What auto-renew locks in. Equals the contract rate when nothing discounts the next term. */
  lockInRate: string;
  lockInTotal: string;
} {
  const termPricing = getPeriodPricing(tier, billingPeriod);
  const months = getCommitmentMonths(billingPeriod);
  const listMonthly = termPricing.monthlyCents;
  const listTotal = listMonthly * months;
  // The TERM's renewal price, not the monthly plan's. contract_auto_renew
  // = false means "roll to month-to-month at the renewal price" and
  // /api/billing/auto-renew OFF re-creates the commitment schedule whose
  // phase 2 is resolveRenewalPriceId(tier, billingPeriod). Reading
  // getPeriodPricing(tier, "monthly") instead had the email quoting
  // $279/mo to a biennial Standard tenant whose billing page, and whose
  // Stripe schedule, both said $189/mo.
  //
  // #1021's monthly nudge legitimately uses the monthly plan's renewal
  // rate, because a monthly plan really does roll to its own ongoing
  // price. Reusing that shape here is what broke it.
  const priced = quote
    ? contractNudgeRates({
        tier,
        period: billingPeriod,
        promo: quote.promo ?? null,
        discount: quote.discount,
        now: quote.now,
        nextInvoiceAt: quote.nextInvoiceAt,
        periodStartAt: quote.periodStartAt ?? null,
        periodEndAt: quote.periodEndAt ?? null
      })
    : {
        currentMonthlyCents: listMonthly,
        currentTotalCents: listTotal,
        renewalMonthlyCents: termPricing.renewalMonthlyCents,
        lockInMonthlyCents: listMonthly,
        lockInTotalCents: listTotal
      };
  return {
    term: billingPeriod === "biennial" ? "24-month" : "12-month",
    contractRate: ratePerMonthDisplay(priced.currentMonthlyCents),
    contractTotal: formatPriceCents(priced.currentTotalCents),
    renewalRate: ratePerMonthDisplay(priced.renewalMonthlyCents),
    lockInRate: ratePerMonthDisplay(priced.lockInMonthlyCents),
    lockInTotal: formatPriceCents(priced.lockInTotalCents)
  };
}

export function buildContractTermNudgeEmail(input: ContractTermNudgeInput): ContractTermNudgeEmail {
  const locale = input.locale ?? defaultLocale;
  const copy = emailMessagesForLocale(locale).contractTermNudge;
  const amounts = contractTermNudgeAmounts(
    input.tier,
    input.billingPeriod,
    input.now
      ? {
          promo: input.promo,
          discount: input.discount,
          now: input.now,
          nextInvoiceAt: new Date(input.periodEndAt),
          periodStartAt: input.periodStartAt,
          periodEndAt: input.periodEndAt
        }
      : undefined
  );
  // Spanish uses the localized term label from the catalog.
  const term =
    locale === "es"
      ? input.billingPeriod === "biennial"
        ? copy.termBiennial
        : copy.termAnnual
      : amounts.term;
  const date = emailDate(new Date(input.periodEndAt), locale, input.timeZone);
  const normalizedSite = input.siteUrl.replace(/\/$/, "");
  const billingUrl = `${normalizedSite}/dashboard/billing`;

  const subject = copy.subject;
  const textLines = [
    copy.line1,
    fmtEmail(copy.line2, {
      term,
      contractRate: amounts.contractRate,
      date,
      renewalRate: amounts.renewalRate
    }),
    fmtEmail(copy.line3, {
      term,
      lockInRate: amounts.lockInRate,
      lockInTotal: amounts.lockInTotal
    }),
    copy.line4
  ];
  const signoff = emailMessagesForLocale(locale).ncSignoff;
  const text = [
    ...textLines,
    fmtEmail(copy.openBillingFallback, { billingUrl }),
    signoff
  ].join("\n\n");

  const html = buildBrandedEmailHtml({
    siteUrl: normalizedSite,
    documentTitle: subject,
    heading: subject,
    bodyBlocks: textLines.map((t) => ({ kind: "text" as const, text: t })),
    cta: { label: copy.cta, href: billingUrl },
    includeFallbackLink: true,
    recipientEmail: input.recipientEmail
  });

  return { subject, text, html };
}
