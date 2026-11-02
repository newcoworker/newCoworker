"use client";

import { useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";

type Props = {
  businessId: string;
  initialEnabled: boolean;
  initialDomains: string[];
};

/**
 * Settings, Channels: the SMS short-link off switch.
 *
 * On, outbound texts rewrite long URLs to /s/<code> redirects as before,
 * except URLs on a never-shorten domain, which go out untouched. Off,
 * every URL goes out untouched and no short-link rows are minted. The
 * switch and the domain list are always saved as a pair, so the two can
 * never drift apart in the UI.
 *
 * The toggle flips optimistically (matching the Facebook publish
 * switch); the domain list saves on submit, because a textarea has no
 * single flip moment. Either save rolls back on failure.
 */
export function SmsShortLinksSettings({ businessId, initialEnabled, initialDomains }: Props) {
  const t = useTranslations("dashboard.settings");
  const [enabled, setEnabled] = useState(initialEnabled);
  const [domainsText, setDomainsText] = useState(initialDomains.join("\n"));
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function parseDomains(text: string): string[] {
    return text
      .split(/[\n,]+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }

  async function save(nextEnabled: boolean, nextDomains: string[]): Promise<boolean> {
    setError(null);
    setSaved(false);
    setSaving(true);
    try {
      const res = await fetch("/api/dashboard/sms-short-links", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId,
          enabled: nextEnabled,
          neverShortenDomains: nextDomains
        })
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        setError(json?.error?.message ?? t("smsShortLinksSaveFailed"));
        return false;
      }
      setSaved(true);
      return true;
    } catch {
      setError(t("smsShortLinksSaveFailed"));
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function toggle(next: boolean) {
    setEnabled(next);
    const ok = await save(next, parseDomains(domainsText));
    if (!ok) setEnabled(!next);
  }

  async function submitDomains(e: FormEvent) {
    e.preventDefault();
    await save(enabled, parseDomains(domainsText));
  }

  return (
    <Card>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-parchment">{t("smsShortLinksTitle")}</h2>
          <p className="text-xs text-parchment/40 mt-1">{t("smsShortLinksHint")}</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={t("smsShortLinksTitle")}
          disabled={saving}
          onClick={() => toggle(!enabled)}
          className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
            enabled ? "bg-claw-green" : "bg-parchment/20"
          }`}
        >
          <span
            className={`inline-block h-4 w-4 transform rounded-full bg-deep-ink transition-transform ${
              enabled ? "translate-x-6" : "translate-x-1"
            }`}
          />
        </button>
      </div>
      {!enabled ? (
        <p className="text-[11px] text-parchment/50 mt-3">{t("smsShortLinksOffNote")}</p>
      ) : null}
      <form onSubmit={submitDomains} className="mt-4 space-y-2">
        <label
          htmlFor="sms-never-shorten-domains"
          className="block text-xs font-semibold text-parchment"
        >
          {t("smsShortLinksDomainsLabel")}
        </label>
        <textarea
          id="sms-never-shorten-domains"
          value={domainsText}
          onChange={(e) => {
            setDomainsText(e.target.value);
            setSaved(false);
          }}
          rows={3}
          placeholder="example.com"
          className="w-full rounded-lg border border-parchment/10 bg-parchment/[0.02] px-3 py-2 text-sm text-parchment placeholder:text-parchment/30"
        />
        <p className="text-[11px] text-parchment/40">{t("smsShortLinksDomainsHint")}</p>
        <div className="flex items-center gap-3">
          <Button type="submit" disabled={saving}>
            {saving ? t("smsShortLinksSaving") : t("smsShortLinksSave")}
          </Button>
          {saved ? <p className="text-[11px] text-claw-green">{t("smsShortLinksSaved")}</p> : null}
          {error ? <p className="text-[11px] text-red-300">{error}</p> : null}
        </div>
      </form>
    </Card>
  );
}
