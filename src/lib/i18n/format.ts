import type { AppLocale } from "@/i18n/routing";

const INTL_LOCALE: Record<AppLocale, string> = {
  en: "en-US",
  es: "es-US"
};

export function intlLocaleForApp(locale: AppLocale): string {
  return INTL_LOCALE[locale];
}

/**
 * Short calendar date in the app locale. An unknown locale tag falls back
 * to English. A missing value uses `fallback`; an unparseable value is
 * returned as given so the screen does not say "Invalid Date".
 */
export function formatShortDate(
  iso: string | null | undefined,
  locale: string,
  fallback = "–"
): string {
  if (!iso) return fallback;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const intl = locale === "es" ? INTL_LOCALE.es : INTL_LOCALE.en;
  return new Date(ms).toLocaleDateString(intl, {
    year: "numeric",
    month: "short",
    day: "numeric"
  });
}

export function formatPricePerMonthLocalized(
  cents: number,
  locale: AppLocale
): string {
  const intl = intlLocaleForApp(locale);
  const dollars = cents / 100;
  if (Number.isInteger(dollars)) {
    return `$${dollars.toLocaleString(intl)}`;
  }
  const [integer, decimal] = dollars.toFixed(2).split(".");
  return `$${parseInt(integer, 10).toLocaleString(intl)}.${decimal}`;
}
