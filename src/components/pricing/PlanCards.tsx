"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { track } from "@vercel/analytics";
import { PLAN_CARD_ROWS, PlanCard } from "@/components/pricing/PlanCard";
import type { BillingPeriod } from "@/lib/plans/tier";
import type { AppLocale } from "@/i18n/routing";
import { localizedMarketingHref } from "@/lib/i18n/es-routes";
import { listWhiteGlovePackages } from "@/lib/plans/white-glove";
import { listComparisonRows } from "@/lib/plans/comparison";
import {
  getPeriodOptions,
  getPeriodSummary,
  getTierCards,
  getTierSavings
} from "@/lib/plans/tier-display";

/**
 * The plan-selection UI shared by /onboard (checkout entry) and the public
 * /pricing page: billing-period toggle, tier cards, and the white-glove
 * onboarding add-on grid. All display data comes from `tier-display.ts`.
 */
export function PlanCards({
  /**
   * Where the cards' "compare all features" link points. /pricing passes a
   * same-page anchor; /onboard has no table of its own, so it falls back to
   * the pricing page's.
   */
  compareHref = "/pricing#compare",
  tone = "dark"
}: {
  compareHref?: string;
  /** Homepage uses light. /pricing and /onboard stay on the dark shell. */
  tone?: "dark" | "light";
} = {}) {
  const light = tone === "light";
  const t = useTranslations("marketing.planCards");
  const locale = useLocale() as AppLocale;
  const [period, setPeriod] = useState<BillingPeriod>("biennial");

  const starterSavings = getTierSavings("starter");
  const standardSavings = getTierSavings("standard");
  const tiers = getTierCards(period, locale);
  const periodOptions = getPeriodOptions(locale);
  const periodSummary = getPeriodSummary(period, locale);
  const compareCount = listComparisonRows(locale).length;

  const savingsFor = (tierId: string): number | undefined => {
    if (tierId === "enterprise" || period === "monthly") return undefined;
    const committed = period as "biennial" | "annual";
    return tierId === "starter" ? starterSavings[committed] : standardSavings[committed];
  };

  return (
    <div className="space-y-10">
      {/* Billing period selector */}
      <div className="space-y-4">
        <div className="flex justify-center">
          <div
            className={`grid w-full max-w-3xl grid-cols-3 gap-1 rounded-2xl border p-1.5 md:inline-flex md:w-auto ${light ? "border-parchment/10 bg-surface-card" : "border-parchment/15 bg-parchment/5 shadow-[0_12px_32px_rgba(0,0,0,0.18)]"}`}
          >
            {periodOptions.map((opt) => (
              <button
                key={opt.id}
                onClick={() => {
                  track("billing_period_toggled", { period: opt.id });
                  setPeriod(opt.id);
                }}
                className={[
                  "min-w-0 rounded-xl px-2 py-3 text-center text-sm font-semibold transition-all duration-200 sm:px-4 md:px-5",
                  period === opt.id
                    ? "bg-claw-green text-deep-ink shadow-[0_8px_24px_color-mix(in_srgb,var(--claw-green)_28%,transparent)]"
                    : light
                      ? "text-parchment/70 hover:bg-parchment/5 hover:text-parchment"
                      : "text-parchment/72 hover:bg-parchment/8 hover:text-parchment"
                ].join(" ")}
              >
                <span className="block leading-tight md:inline">{opt.label}</span>
                {opt.id !== "monthly" && (
                  <span
                    className={[
                      "mt-1 inline-flex max-w-full items-center justify-center rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-tight transition-colors duration-200 sm:px-2 sm:text-[11px] md:ml-2 md:mt-0",
                      period === opt.id
                        ? "bg-deep-ink/14 text-parchment"
                        : "bg-transparent text-claw-green"
                    ].join(" ")}
                  >
                    {t("saveUpTo", {
                      percent: Math.max(starterSavings[opt.id], standardSavings[opt.id])
                    })}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>

        <div
          key={period}
          className={`animate-fade-slide-up rounded-2xl border px-4 py-4 sm:px-5 ${light ? "border-parchment/10 bg-surface-card" : "border-signal-teal/22 bg-parchment/4"}`}
        >
          <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
            <div className="min-w-0">
              <p className={`text-sm font-semibold ${light ? "text-parchment" : "text-parchment"}`}>
                {periodSummary.title}
              </p>
              <p className={`mt-1 text-sm ${light ? "text-parchment/70" : "text-parchment/68"}`}>
                {periodSummary.description}
              </p>
            </div>

            {period === "monthly" ? (
              <div
                className="rounded-xl bg-deep-ink/45 px-4 py-3 text-sm text-parchment/75 md:max-w-xs"
              >
                {t("monthlyNote")}
              </div>
            ) : (
              <div className="grid gap-2 md:grid-cols-2 md:min-w-[320px]">
                <div className="rounded-xl bg-deep-ink/45 px-4 py-3">
                  <p className="text-[11px] uppercase tracking-[0.18em] text-parchment/55">
                    {t("standardSavings")}
                  </p>
                  <p className="mt-1 text-base font-bold text-claw-green sm:text-lg">
                    {t("savingsPercent", { percent: standardSavings[period as "biennial" | "annual"] })}
                  </p>
                </div>
                <div className="rounded-xl bg-deep-ink/45 px-4 py-3">
                  <p className="text-[11px] uppercase tracking-[0.18em] text-parchment/55">
                    {t("starterSavings")}
                  </p>
                  <p className="mt-1 text-base font-bold text-claw-green sm:text-lg">
                    {t("savingsPercent", { percent: starterSavings[period as "biennial" | "annual"] })}
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* `grid-rows-[repeat(PLAN_CARD_ROWS,auto)]` plus a subgrid inside each
          card is what keeps the price, strip, button, and bullet bands level
          across all three tiers even though each holds a different amount of
          text. Without it the three CTAs land at three different heights. */}
      <div
        className="grid grid-cols-1 gap-6 md:grid-cols-2 xl:grid-cols-3"
        style={{ gridTemplateRows: `repeat(${PLAN_CARD_ROWS}, auto)` }}
      >
        {tiers.map((tier) => (
          <PlanCard
            key={tier.id}
            tier={tier}
            period={period}
            savingsPercent={savingsFor(tier.id)}
            compareHref={compareHref}
            compareCount={compareCount}
            tone={tone}
          />
        ))}
      </div>

      {/* White-glove onboarding (Phase C5). Deliberately unpriced here:
          public pages route interest to /contact as a sales lead, and the
          specialist quotes from there. Purchase happens from Billing. */}
      <div className={`rounded-2xl border px-5 py-5 ${light ? "border-parchment/10 bg-surface-card" : "border-parchment/15 bg-parchment/4"}`}>
        <h2 className={`text-lg font-bold ${light ? "text-parchment" : "text-parchment"}`}>
          {t("whiteGloveTitle")}
        </h2>
        <p className={`mt-1 text-sm ${light ? "text-parchment/70" : "text-parchment/60"}`}>
          {t("whiteGloveBody")}
        </p>
        <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4">
          {listWhiteGlovePackages(locale).map((pkg) => (
            <div
              key={pkg.id}
              className="rounded-xl border border-parchment/15 bg-deep-ink/40 p-4"
            >
              <p className="text-sm font-semibold text-parchment">{pkg.name}</p>
              <p className="mt-1 text-xs text-parchment/65">{pkg.description}</p>
              <ul className="mt-3 space-y-1.5">
                {pkg.features.map((f) => (
                  <li key={f} className="flex items-start gap-2 text-xs text-parchment/75">
                    <span className="mt-0.5 text-claw-green">✓</span>
                    {f}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <a
          href={localizedMarketingHref("/contact?topic=white-glove", locale)}
          onClick={() => track("white_glove_interest")}
          className="mt-5 block w-full rounded-lg bg-claw-green px-4 py-2.5 text-center text-sm font-semibold text-deep-ink transition-colors hover:bg-claw-green/90 md:mx-auto md:max-w-sm"
        >
          {t("whiteGloveCta")}
        </a>
      </div>
    </div>
  );
}
