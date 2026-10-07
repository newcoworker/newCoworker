/**
 * Approved HQ prices for sales mode.
 *
 * Every figure is read from the same helpers the public pricing page uses
 * (`getTierCards`, white-glove packages). Nothing here is a handwritten
 * dollar amount. Enterprise stays "Custom" because the catalog price is
 * $0, and quoting that would be a lie.
 */
import { siteUrl } from "@/lib/marketing/site-url";
import { getTierCards } from "@/lib/plans/tier-display";
import type { BillingPeriod } from "@/lib/plans/tier";
import { listWhiteGlovePackages } from "@/lib/plans/white-glove";
import { formatPriceCents } from "@/lib/pricing";

const PERIODS: BillingPeriod[] = ["monthly", "annual", "biennial"];

const PERIOD_LABEL: Record<BillingPeriod, string> = {
  monthly: "Monthly",
  annual: "Annual",
  biennial: "Biennial (two years)"
};

/**
 * The only prices an HQ sales conversation may quote.
 * `compact` is the phone version: monthly rates in full, and a pointer at
 * the pricing page for the other terms so the live call stays inside the
 * prompt budget. It still must not invent an annual or biennial number.
 */
export function approvedHqPricingBlock(style: "full" | "compact" = "full"): string {
  const lines: string[] = [
    "Approved pricing. Quote only the figures in this block. They are the public pricing page. Do not invent a discount, a usage overage price, or a result.",
    `Signup page: ${siteUrl("/signup")}`,
    `Pricing page: ${siteUrl("/pricing")}`
  ];
  const periods = style === "compact" ? (["monthly"] as BillingPeriod[]) : PERIODS;

  for (const period of periods) {
    lines.push(`${PERIOD_LABEL[period]}:`);
    for (const card of getTierCards(period)) {
      if (card.id === "enterprise") {
        lines.push(
          "Enterprise: Custom. Do not quote a dollar amount. Contact the team for pricing."
        );
        continue;
      }
      const bits = [`${card.name}: ${card.price}`];
      if (card.originalPrice) bits.push(`intro, then the regular rate is ${card.originalPrice}`);
      // Paid cards always carry a renewal line. Enterprise is handled above.
      bits.push(`${card.renewal}`);
      if (card.introOffer) bits.push(card.introOffer);
      if (card.total) bits.push(card.total);
      lines.push(bits.join(". ") + ".");
    }
  }

  if (style === "compact") {
    lines.push(
      "Annual and biennial rates are on the pricing page. Text that page if they ask. Do not invent those rates."
    );
  }

  lines.push(`Setup: ${getTierCards("monthly")[0].setup}`);

  lines.push("White-glove packages (one-time, optional):");
  for (const pack of listWhiteGlovePackages()) {
    lines.push(
      `${pack.name}: ${formatPriceCents(pack.priceCents)} one time. ${pack.description}`
    );
  }

  return lines.join("\n");
}
