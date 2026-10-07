"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { parseEnvelope } from "@/lib/client/api-envelope";
import { SALES_PLAYBOOK_MAX_CHARS } from "@/lib/sales-mode/playbook";

type Props = {
  businessId: string;
  initialEnabled: boolean;
  initialPlaybook: string;
};

export function SalesModeSection({ businessId, initialEnabled, initialPlaybook }: Props) {
  const t = useTranslations("dashboard.pages");
  const router = useRouter();
  const [enabled, setEnabled] = useState(initialEnabled);
  const [playbook, setPlaybook] = useState(initialPlaybook);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const overLimit = playbook.length > SALES_PLAYBOOK_MAX_CHARS;

  async function save(nextEnabled: boolean, nextPlaybook: string) {
    if (nextPlaybook.length > SALES_PLAYBOOK_MAX_CHARS) return;
    setError(null);
    setSaved(false);
    setSaving(true);
    const prevEnabled = enabled;
    const prevPlaybook = playbook;
    setEnabled(nextEnabled);
    setPlaybook(nextPlaybook);
    try {
      const res = await fetch("/api/business/sales-mode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId, enabled: nextEnabled, playbook: nextPlaybook })
      });
      const env = await parseEnvelope<{ enabled: boolean; playbook: string }>(res);
      if (!env.ok) {
        setEnabled(prevEnabled);
        setPlaybook(prevPlaybook);
        setError(env.error.message);
        return;
      }
      setEnabled(env.data.enabled);
      setPlaybook(env.data.playbook);
      setSaved(true);
      router.refresh();
    } catch {
      setEnabled(prevEnabled);
      setPlaybook(prevPlaybook);
      setError(t("salesModeSaveError"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <div className="flex flex-col gap-4">
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-parchment">{t("salesModeTitle")}</h2>
            <p className="text-xs text-parchment/50 mt-1 max-w-xl">{t("salesModeSubtitle")}</p>
          </div>
          <Button
            type="button"
            size="sm"
            variant={enabled ? "primary" : "secondary"}
            loading={saving}
            disabled={overLimit}
            onClick={() => save(!enabled, playbook)}
          >
            {enabled ? t("salesModeOn") : t("salesModeOff")}
          </Button>
        </div>
        <p className="text-xs text-parchment/60">
          {enabled ? t("salesModeOnHint") : t("salesModeOffHint")}
        </p>
        <p className="text-xs text-parchment/50">{t("salesModeScope")}</p>
        <div>
          <label className="text-sm font-medium text-parchment" htmlFor="sales-playbook">
            {t("salesModePlaybookLabel")}
          </label>
          <p className="text-xs text-parchment/50 mt-1 mb-2">{t("salesModePlaybookHint")}</p>
          <textarea
            id="sales-playbook"
            value={playbook}
            onChange={(event) => {
              setPlaybook(event.target.value);
              setSaved(false);
            }}
            rows={16}
            className="w-full rounded-lg border border-parchment/15 bg-ink/40 p-3 text-sm text-parchment placeholder:text-parchment/30 focus:outline-none focus:ring-2 focus:ring-signal-teal"
          />
          <p className="mt-2 text-xs text-parchment/40">
            {t("salesModePlaybookCount", {
              count: playbook.length.toLocaleString("en-US"),
              max: SALES_PLAYBOOK_MAX_CHARS.toLocaleString("en-US")
            })}
          </p>
          {overLimit && (
            <p className="mt-2 text-sm text-rose-300 border border-rose-500/40 rounded-lg px-3 py-2 bg-rose-950/30">
              {t("salesModePlaybookTooLong", {
                max: SALES_PLAYBOOK_MAX_CHARS.toLocaleString("en-US")
              })}
            </p>
          )}
        </div>
        <div className="flex items-center gap-3">
          <Button
            type="button"
            size="sm"
            loading={saving}
            disabled={overLimit}
            onClick={() => save(enabled, playbook)}
          >
            {t("salesModeSave")}
          </Button>
          {saved && <span className="text-xs text-parchment/60">{t("salesModeSaved")}</span>}
          {error && <span className="text-xs text-spark-orange">{error}</span>}
        </div>
      </div>
    </Card>
  );
}
