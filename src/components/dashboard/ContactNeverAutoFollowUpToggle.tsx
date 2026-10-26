"use client";

/**
 * Owner switch: this contact is never auto-enrolled in call-end follow-up.
 *
 * Inbound texts and calls are still answered. The switch is the writer's
 * only job; the call-end handler is what honors it.
 */

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/Card";

type Props = {
  businessId: string;
  customerE164: string;
  initialEnabled: boolean;
};

export function ContactNeverAutoFollowUpToggle({
  businessId,
  customerE164,
  initialEnabled
}: Props) {
  const t = useTranslations("dashboard.neverAutoFollowUp");
  const router = useRouter();
  const [enabled, setEnabled] = useState(initialEnabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle(next: boolean) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/dashboard/customers/${encodeURIComponent(customerE164)}/never-auto-follow-up?businessId=${encodeURIComponent(businessId)}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: next })
        }
      );
      if (!res.ok) {
        setError(t("saveFailed"));
        return;
      }
      setEnabled(next);
      router.refresh();
    } catch {
      setError(t("saveFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="p-4 space-y-2">
      <label className="flex items-start gap-2 text-sm text-parchment">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={enabled}
          disabled={busy}
          onChange={(ev) => void toggle(ev.target.checked)}
        />
        <span>
          <span className="font-medium">{t("title")}</span>
          <span className="mt-1 block text-parchment/70">{t("body")}</span>
        </span>
      </label>
      {busy ? <p className="text-xs text-parchment/50">{t("saving")}</p> : null}
      {error ? <p className="text-xs text-red-300">{error}</p> : null}
    </Card>
  );
}
