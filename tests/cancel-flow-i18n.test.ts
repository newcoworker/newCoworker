/**
 * Cancel-flow copy a Spanish owner actually sees.
 *
 * #1874 moved the CancelSheet's static sentences onto dashboard.planCard.
 * What stayed English: the post-cancel GraceBanner (including its Resume
 * button), period dates formatted with the browser locale, and raw API
 * error strings rendered inside the sheet and the resume actions.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createTranslator } from "use-intl/core";
import en from "../messages/en.json";
import es from "../messages/es.json";
import { billingLifecycleErrorCatalogKey } from "@/lib/billing/cancel-copy";
import { formatShortDate } from "@/lib/i18n/format";

const ROOT = join(__dirname, "..");

function source(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8");
}

const GRACE_BANNER = "src/components/billing/GraceBanner.tsx";
const CANCEL_SHEET = "src/components/billing/CancelSheet.tsx";
const PLAN_CARD = "src/components/billing/PlanCard.tsx";

describe("cancel flow user-visible strings", () => {
  it("the grace banner reads the planCard catalog instead of hardcoded English", () => {
    const banner = source(GRACE_BANNER);
    expect(banner).toMatch(/useTranslations\(\s*"dashboard\.planCard"\s*\)/);
    expect(banner).toContain('t("graceHeadlinePaymentFailed")');
    expect(banner).toContain('t("graceHeadlineAdmin")');
    expect(banner).toContain('t("graceHeadlineCanceled")');
    expect(banner).toContain('t("graceBodyPaymentFailed")');
    expect(banner).toContain('t("graceBodyResume")');
    expect(banner).toMatch(/t\.rich\("graceWipeOn"/);
    expect(banner).toContain('t("graceDaysLeft"');
    expect(banner).toContain('t("gracePaymentMayStop")');
    expect(banner).toContain('t("resume")');
    expect(banner).not.toMatch(/Your subscription is canceled/);
    expect(banner).not.toMatch(/Your last payment didn't go through/);
    expect(banner).not.toMatch(/>\s*Resume\s*</);
    expect(banner).not.toMatch(/Could not start checkout/);
    expect(banner).not.toMatch(/Network error starting checkout/);
    expect(banner).not.toMatch(/toLocaleDateString\(\s*undefined/);
  });

  it("the cancel sheet and plan card format dates in the app locale and translate API errors", () => {
    for (const rel of [CANCEL_SHEET, PLAN_CARD]) {
      const text = source(rel);
      expect(text, rel).not.toMatch(/toLocaleDateString\(\s*undefined/);
      expect(text, rel).toContain("formatShortDate");
      expect(text, rel).toContain("billingLifecycleErrorCatalogKey");
    }
    const sheet = source(CANCEL_SHEET);
    // The server message is an input to the catalog map. It must not be
    // what the sheet renders.
    expect(sheet).not.toMatch(/setError\([^)]*error\.message/);
  });

  it("Spanish grace and cancel-error lines are translated, not copies of English", () => {
    const keys = [
      "graceHeadlinePaymentFailed",
      "graceHeadlineAdmin",
      "graceHeadlineCanceled",
      "graceBodyPaymentFailed",
      "graceBodyResume",
      "graceWipeOn",
      "graceDaysLeft",
      "gracePaymentMayStop",
      "graceCheckoutFailed",
      "graceCheckoutNetworkError",
      "cancelErrorRefundWindow",
      "cancelErrorRefundUsed",
      "cancelErrorPlacement",
      "cancelErrorMissingContext",
      "cancelErrorNotActive",
      "cancelErrorAlreadyCanceled",
      "cancelErrorNoStripe",
      "cancelErrorUsageUnverified",
      "cancelErrorFailed",
      "cancelErrorAuth",
      "cancelErrorNotScheduled",
      "graceErrorNotInGrace",
      "graceErrorCap",
      "graceErrorTier",
      "graceErrorPeriod",
      "graceErrorFailed",
      "graceErrorEligibility",
      "graceErrorNoOwnerEmail"
    ] as const;
    const enCard = en.dashboard.planCard;
    const esCard = es.dashboard.planCard;
    for (const key of keys) {
      expect(enCard[key], key).toEqual(expect.any(String));
      expect(esCard[key], key).toEqual(expect.any(String));
      expect(esCard[key], key).not.toBe(enCard[key]);
      expect(esCard[key], key).not.toMatch(/\bResume\b/);
      expect(esCard[key], key).not.toMatch(/\bCancel\b/);
    }
    expect(esCard.graceHeadlineCanceled).toMatch(/suscripción/i);
    expect(esCard.graceDaysLeft).toContain("plural");
    expect(esCard.resume).toBe("Reanudar");
  });

  it("the day-count and wipe lines format in both locales", () => {
    const enT = createTranslator({ locale: "en", messages: en.dashboard.planCard });
    const esT = createTranslator({ locale: "es", messages: es.dashboard.planCard });
    expect(enT("graceDaysLeft", { days: 1 })).toBe("(1 day left).");
    expect(enT("graceDaysLeft", { days: 3 })).toBe("(3 days left).");
    expect(esT("graceDaysLeft", { days: 1 })).toBe("(1 día restante).");
    expect(esT("graceDaysLeft", { days: 3 })).toBe("(3 días restantes).");
    expect(enT.rich("graceWipeOn", { date: () => "Oct 5, 2026" })).toBe(
      "Your data will be permanently wiped on Oct 5, 2026"
    );
    expect(esT.rich("graceWipeOn", { date: () => "5 oct 2026" })).toBe(
      "Tus datos se borrarán de forma permanente el 5 oct 2026"
    );
    expect(esT("graceHeadlineCanceled")).toBe("Tu suscripción está cancelada");
    expect(esT("cancelErrorFailed")).toBe("La cancelación falló. Inténtalo de nuevo.");
  });
});

describe("billingLifecycleErrorCatalogKey", () => {
  it("maps every cancel and resume server message onto a planCard key", () => {
    const cases: Array<[string, string]> = [
      ["refund_window_closed", "cancelErrorRefundWindow"],
      ["refund_already_used", "cancelErrorRefundUsed"],
      ["refund_not_available_for_placement", "cancelErrorPlacement"],
      ["missing_context", "cancelErrorMissingContext"],
      ["subscription_not_active", "cancelErrorNotActive"],
      ["subscription_already_canceled", "cancelErrorAlreadyCanceled"],
      ["no_stripe_subscription", "cancelErrorNoStripe"],
      ["usage_window_unknown", "cancelErrorUsageUnverified"],
      ["Could not verify usage charges; please retry", "cancelErrorUsageUnverified"],
      ["Cancellation failed; please retry", "cancelErrorFailed"],
      ["business_not_found", "cancelErrorMissingContext"],
      ["subscription_not_found", "cancelErrorMissingContext"],
      ["Business not found", "cancelErrorMissingContext"],
      ["Authentication required", "cancelErrorAuth"],
      ["subscription_not_cancel_at_period_end", "cancelErrorNotScheduled"],
      ["subscription_not_in_grace", "graceErrorNotInGrace"],
      ["lifetime_subscription_cap_reached", "graceErrorCap"],
      ["unsupported_reactivation_tier", "graceErrorTier"],
      ["unsupported_reactivation_period", "graceErrorPeriod"],
      ["Reactivation failed; please retry", "graceErrorFailed"],
      ["Could not verify subscription eligibility", "graceErrorEligibility"],
      ["This business has no owner email on file", "graceErrorNoOwnerEmail"],
      ["An unexpected error occurred", "cancelCouldNotCancel"],
      ["Invalid request", "cancelCouldNotCancel"]
    ];
    for (const [message, key] of cases) {
      expect(billingLifecycleErrorCatalogKey(message), message).toBe(key);
      expect(en.dashboard.planCard[key as keyof typeof en.dashboard.planCard]).toEqual(
        expect.any(String)
      );
    }
  });

  it("does not pass an unknown or prototype message through as English", () => {
    expect(billingLifecycleErrorCatalogKey("Something new went wrong")).toBeNull();
    expect(billingLifecycleErrorCatalogKey("toString")).toBeNull();
    expect(billingLifecycleErrorCatalogKey("")).toBeNull();
  });
});

describe("formatShortDate", () => {
  const noon = "2026-10-05T12:00:00Z";

  it("uses the app locale, and keeps a missing or unparseable value honest", () => {
    const english = formatShortDate(noon, "en");
    const spanish = formatShortDate(noon, "es");
    expect(english).toMatch(/Oct/);
    expect(english).toContain("2026");
    expect(spanish.toLowerCase()).toContain("oct");
    expect(spanish).not.toBe(english);
    expect(formatShortDate(noon, "fr")).toBe(english);
    expect(formatShortDate(null, "es")).toBe("–");
    expect(formatShortDate(undefined, "es", "final del período actual")).toBe(
      "final del período actual"
    );
    expect(formatShortDate("", "en")).toBe("–");
    expect(formatShortDate("not-a-date", "es")).toBe("not-a-date");
  });
});
