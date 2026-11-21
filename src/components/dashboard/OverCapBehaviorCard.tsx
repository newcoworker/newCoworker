"use client";

/**
 * Over-cap behavior card.
 *
 * The owner chooses what happens when the AI budget is used up: keep
 * replying on the free local model (default) or pause AI-generated replies
 * until more usage is bought. Lives directly below the Phone Number card
 * on the dashboard. The Buy more button goes to Billing in either mode;
 * buying restores the main model automatically because the cap rises.
 *
 * The over-cap highlight is an approximation from the allowance snapshot:
 * overage means spend has passed the cap plus packs, and plan spend at or
 * over the cap with no pack balance left means the same. It only changes
 * the badge, never the setting itself.
 */

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Badge } from "@/components/ui/Badge";
import { Card } from "@/components/ui/Card";
import { parseEnvelope } from "@/lib/client/api-envelope";
import type { OverCapBehavior } from "@/lib/dashboard-chat/local-gate";
import type { AllowanceSnapshot } from "@/lib/plans/allowance-snapshot";

export function isChatOverCap(snapshot: AllowanceSnapshot | null): boolean {
  if (!snapshot || snapshot.planCap == null) return false;
  if (snapshot.overageUnits > 0) return true;
  const packRemaining = snapshot.packs.reduce((sum, pack) => sum + pack.remaining, 0);
  return snapshot.planUsed >= snapshot.planCap && packRemaining <= 0;
}

type Props = {
  businessId: string;
  initialBehavior: OverCapBehavior;
  chatAllowance: AllowanceSnapshot | null;
};

export function OverCapBehaviorCard({ businessId, initialBehavior, chatAllowance }: Props) {
  const router = useRouter();
  const t = useTranslations("dashboard.home.overCap");
  const [behavior, setBehavior] = useState<OverCapBehavior>(initialBehavior);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const overCap = isChatOverCap(chatAllowance);

  async function saveBehavior(next: OverCapBehavior) {
    if (next === behavior || saving) return;
    setSaveError(null);
    setSaving(true);
    try {
      const res = await fetch("/api/business/over-cap-behavior", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId, behavior: next })
      });
      const env = await parseEnvelope<{ overCapBehavior: OverCapBehavior }>(res);
      if (!env.ok) {
        setSaveError(env.error.message);
        return;
      }
      setBehavior(env.data.overCapBehavior);
      router.refresh();
    } catch {
      setSaveError(t("saveError"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className={overCap ? "border-spark-orange/50 bg-spark-orange/10" : undefined}>
      <div className="flex flex-col gap-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-parchment mb-1">{t("title")}</h2>
            <p className="text-xs text-parchment/50 max-w-xl">{t("body")}</p>
          </div>
          {overCap && <Badge variant="error">{t("overCapBadge")}</Badge>}
        </div>

        <div className="flex flex-col gap-3">
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="radio"
              name="over-cap-behavior"
              value="local"
              checked={behavior === "local"}
              onChange={() => saveBehavior("local")}
              disabled={saving}
              className="mt-1"
            />
            <span>
              <span className="text-sm font-medium text-parchment">
                {t("localTitle")}{" "}
                <span className="text-parchment/40 font-normal">{t("localDefault")}</span>
              </span>
              <span className="block text-xs text-parchment/50 mt-0.5">{t("localBody")}</span>
            </span>
          </label>

          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="radio"
              name="over-cap-behavior"
              value="pause"
              checked={behavior === "pause"}
              onChange={() => saveBehavior("pause")}
              disabled={saving}
              className="mt-1"
            />
            <span>
              <span className="text-sm font-medium text-parchment">{t("pauseTitle")}</span>
              <span className="block text-xs text-parchment/50 mt-0.5">{t("pauseBody")}</span>
            </span>
          </label>
        </div>

        {saveError && (
          <p className="text-xs text-spark-orange" role="alert">
            {saveError}
          </p>
        )}

        <div>
          <a
            href="/dashboard/billing"
            className="inline-block rounded-lg bg-claw-green text-deep-ink px-5 py-2.5 font-semibold text-sm hover:bg-claw-green/90 transition-colors"
          >
            {t("buyMore")}
          </a>
        </div>
      </div>
    </Card>
  );
}
