/**
 * Dashboard-wide banner shown whenever the current business is in the
 * post-cancellation grace window (status=`canceled` AND `grace_ends_at` in
 * the future). Explains the wipe deadline and gives a single Resume
 * call-to-action. User-cancel Resume starts Checkout immediately.
 * Payment-failure Resume is the same Checkout, with copy that access
 * returns only after the card is updated and the charge succeeds.
 *
 * Rendered from the dashboard layout so every dashboard page surfaces the
 * warning, not just `/dashboard/billing`.
 */

"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/Button";
import { billingLifecycleErrorCatalogKey } from "@/lib/billing/cancel-copy";
import { formatShortDate } from "@/lib/i18n/format";

type Props = {
  graceEndsAt: string;
  /**
   * Display hint so the CTA copy reads right depending on why we're in
   * grace. Accepts the full CancelReason union; we only branch on the
   * distinctions users care about.
   */
  reason?:
    | "user_refund"
    | "user_period_end"
    | "payment_failed"
    | "admin_force"
    | "upgrade_switch"
    | "stripe_external"
    | null;
};

function daysUntil(iso: string): number {
  try {
    const ms = new Date(iso).getTime() - Date.now();
    return Math.max(0, Math.ceil(ms / (24 * 60 * 60 * 1000)));
  } catch {
    return 0;
  }
}

export function GraceBanner({ graceEndsAt, reason }: Props) {
  const t = useTranslations("dashboard.planCard");
  const locale = useLocale();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const days = daysUntil(graceEndsAt);
  const paymentFailed = reason === "payment_failed";
  const headline =
    reason === "payment_failed"
      ? t("graceHeadlinePaymentFailed")
      : reason === "admin_force"
        ? t("graceHeadlineAdmin")
        : t("graceHeadlineCanceled");

  async function handleResume() {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/billing/reactivate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "resubscribe" })
      });
      const json = (await res.json().catch(() => null)) as
        | { ok: true; data: { checkoutUrl: string } }
        | { ok: false; error: { message: string } }
        | null;
      if (!res.ok || !json || json.ok === false) {
        const serverMessage = json && json.ok === false ? json.error.message : "";
        setError(t(billingLifecycleErrorCatalogKey(serverMessage) ?? "graceCheckoutFailed"));
        setLoading(false);
        return;
      }
      window.location.assign(json.data.checkoutUrl);
    } catch {
      setError(t("graceCheckoutNetworkError"));
      setLoading(false);
    }
  }

  return (
    <div
      role="status"
      className="rounded-xl border border-spark-orange/40 bg-spark-orange/10 px-4 py-3 flex flex-col sm:flex-row sm:items-center gap-3"
    >
      <div className="flex-1">
        <p className="text-sm font-semibold text-spark-orange">{headline}</p>
        <p className="text-xs text-parchment/70 mt-1">
          {paymentFailed ? t("graceBodyPaymentFailed") : t("graceBodyResume")}{" "}
          {t.rich("graceWipeOn", {
            date: () => (
              <span className="font-mono">
                {formatShortDate(graceEndsAt, locale, graceEndsAt)}
              </span>
            )
          })}
          {days > 0 ? ` ${t("graceDaysLeft", { days })}` : "."}
          {paymentFailed ? ` ${t("gracePaymentMayStop")}` : ""}
        </p>
        {error && (
          <p className="mt-2 text-xs text-spark-orange" role="alert">
            {error}
          </p>
        )}
      </div>
      <Button
        size="sm"
        variant="primary"
        loading={loading}
        onClick={handleResume}
      >
        {t("resume")}
      </Button>
    </div>
  );
}
