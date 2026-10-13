"use client";

/**
 * The contact-page view of a do-not-contact flag, plus the undo control.
 *
 * Undo clears the flag so future follow-ups can include this person. It
 * does not restart the runs that were canceled when they asked to stop.
 */

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";

type Props = {
  businessId: string;
  customerE164: string;
  quote: string | null;
  at: string | null;
};

export function ContactDoNotContactCard({ businessId, customerE164, quote, at }: Props) {
  const t = useTranslations("dashboard.doNotContact");
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function undo() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/dashboard/customers/${encodeURIComponent(customerE164)}/do-not-contact?businessId=${encodeURIComponent(businessId)}`,
        { method: "POST" }
      );
      if (!res.ok) {
        setError(t("undoFailed"));
        return;
      }
      router.refresh();
    } catch {
      setError(t("undoFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="border border-amber-400/40 bg-amber-400/5 p-4 space-y-3">
      <div>
        <h2 className="text-sm font-medium text-parchment">{t("title")}</h2>
        <p className="mt-1 text-sm text-parchment/70">{t("body")}</p>
      </div>
      {quote ? (
        <p className="text-sm text-parchment">
          <span className="text-parchment/50">{t("quoteLabel")}: </span>
          {quote}
        </p>
      ) : null}
      {at ? <p className="text-xs text-parchment/45">{at}</p> : null}
      <p className="text-xs text-parchment/50">{t("undoHelp")}</p>
      <div className="flex items-center gap-3">
        <Button type="button" variant="secondary" onClick={() => void undo()} loading={busy}>
          {busy ? t("undoing") : t("undo")}
        </Button>
        {error ? <p className="text-xs text-red-300">{error}</p> : null}
      </div>
    </Card>
  );
}
