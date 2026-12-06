/**
 * Visible `/pricing` FAQ Q&A, in the order the accordion already renders.
 *
 * Keys are the `marketing.pricing` catalog pairs (`faqBillingQ` /
 * `faqBillingA`, …). `tests/pricing-faq-json-ld.test.ts` pins this list to
 * every `faq…Q` key in en.json and es.json so a new accordion entry without
 * schema (or schema without a visible FAQ) fails CI. Do not add copy here.
 */

import { stripFaqRichMarkup, type FaqJsonLdItem } from "./faq-json-ld";

export const PRICING_FAQ_KEYS = [
  { q: "faqBillingQ", a: "faqBillingA" },
  { q: "faqTermEndQ", a: "faqTermEndA" },
  { q: "faqCarrierFeeQ", a: "faqCarrierFeeA" },
  { q: "faqGuaranteeQ", a: "faqGuaranteeA" },
  { q: "faqCanadaFeeQ", a: "faqCanadaFeeA" },
  { q: "faqMexicoFeeQ", a: "faqMexicoFeeA" },
  { q: "faqKeepNumberQ", a: "faqKeepNumberA" },
  { q: "faqExtraNumbersQ", a: "faqExtraNumbersA" },
  { q: "faqUsageCapsQ", a: "faqUsageCapsA" },
  { q: "faqPrioritySupportQ", a: "faqPrioritySupportA" },
  { q: "faqWhiteGloveQ", a: "faqWhiteGloveA" }
] as const;

type PricingFaqKey =
  (typeof PRICING_FAQ_KEYS)[number]["q"] | (typeof PRICING_FAQ_KEYS)[number]["a"];

/** Interpolations the existing pricing FAQ strings already accept. */
export type PricingFaqVars = {
  carrierFee: string;
  canadaFeeMonthly: string;
  mexicoFeeMonthly: string;
  prioritySupportPrice: string;
  starterRenewal: string;
  standardRenewal: string;
  mexicoSmsCap: string | number;
  contactEmail: string;
};

export type PricingFaqTranslate = (
  key: PricingFaqKey,
  values: PricingFaqVars
) => string;

/**
 * Renders a rich-text FAQ answer to a plain string. Tag handlers return
 * plain text: `email` returns the address, `b` and `link` return the
 * chunks. Backed by next-intl `t.markup` at the call site.
 */
export type PricingFaqRichTranslate = (
  key: PricingFaqKey,
  values: PricingFaqVars,
  handlers: {
    b: (chunks: string) => string;
    link: (chunks: string) => string;
    email: (chunks: string) => string;
  }
) => string;

/** Rich tags render to their inner text for the JSON-LD plain answer. */
const PLAIN_TEXT_HANDLERS = {
  b: (chunks: string) => chunks,
  link: (chunks: string) => chunks,
  email: (chunks: string) => chunks
};

export function pricingFaqEntries(
  t: PricingFaqTranslate,
  values: PricingFaqVars,
  rich: PricingFaqRichTranslate
): FaqJsonLdItem[] {
  return PRICING_FAQ_KEYS.map(({ q, a }) => ({
    question: t(q, values),
    // Plain `t()` returns the raw key (and logs a FORMATTING_ERROR) for
    // answers containing rich tags, so render every answer through the
    // rich path with plain-text handlers, then strip as a safety net.
    // `t.markup` output is identical to plain `t()` for tag-free answers.
    plainAnswer: stripFaqRichMarkup(rich(a, values, PLAIN_TEXT_HANDLERS))
  }));
}
