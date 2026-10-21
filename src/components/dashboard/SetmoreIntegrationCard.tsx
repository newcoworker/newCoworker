"use client";

/**
 * Setmore card for /dashboard/integrations.
 *
 * Free tier: a booking-page URL the coworker texts, a Zapier webhook for
 * busy time, and an iCal feed. Pro (real bookings) renders only when the
 * server says the platform flag is on. There is no sandbox.
 */
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";

type SetmoreSettings = {
  business_id: string;
  booking_page_url: string | null;
  disable_native_booking: boolean;
  ical_feed_url: string | null;
  webhook_secret: string;
  last_webhook_at: string | null;
};

type SavePayload = {
  settings: SetmoreSettings;
  nativePageError: string | null;
  feed: { kind: string; events?: number; detail?: string };
};

const inputClass =
  "w-full rounded-md bg-ink-black/40 border border-parchment/15 px-3 py-2 text-sm " +
  "text-parchment placeholder:text-parchment/30 focus:outline-none focus:border-signal-teal/60";

type ProConnection = {
  has_refresh_token: boolean;
  default_service_key: string | null;
  default_staff_key: string | null;
  is_active: boolean;
};

function isActive(row: SetmoreSettings | null): boolean {
  if (!row) return false;
  if ((row.booking_page_url ?? "").trim().length > 0) return true;
  if ((row.ical_feed_url ?? "").trim().length > 0) return true;
  return Boolean(row.last_webhook_at);
}

export function SetmoreIntegrationCard({
  businessId,
  proEnabled = false
}: {
  businessId: string;
  proEnabled?: boolean;
}) {
  const t = useTranslations("dashboard.integrationsSetmore");
  const [settings, setSettings] = useState<SetmoreSettings | null>(null);
  const [bookingPageUrl, setBookingPageUrl] = useState("");
  const [icalFeedUrl, setIcalFeedUrl] = useState("");
  const [disableNative, setDisableNative] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);
  const [bannerTone, setBannerTone] = useState<"ok" | "warn">("warn");
  const [copied, setCopied] = useState<"url" | "secret" | null>(null);
  const [proConnection, setProConnection] = useState<ProConnection | null>(null);
  const [refreshToken, setRefreshToken] = useState("");
  const [serviceKey, setServiceKey] = useState("");
  const [staffKey, setStaffKey] = useState("");
  const [proSaving, setProSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/integrations/setmore?businessId=${businessId}`);
        const json = (await res.json()) as { data?: SetmoreSettings };
        if (cancelled) return;
        if (!res.ok || !json.data) {
          setBanner(t("loadError"));
          setBannerTone("warn");
          return;
        }
        setSettings(json.data);
        setBookingPageUrl(json.data.booking_page_url ?? "");
        setIcalFeedUrl(json.data.ical_feed_url ?? "");
        setDisableNative(json.data.disable_native_booking);
      } catch {
        if (!cancelled) {
          setBanner(t("loadError"));
          setBannerTone("warn");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [businessId, t]);

  useEffect(() => {
    if (!proEnabled) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/integrations/setmore/connection?businessId=${businessId}`);
        const json = (await res.json()) as { data?: { connection?: ProConnection | null } };
        if (cancelled || !res.ok) return;
        const connection = json.data?.connection ?? null;
        setProConnection(connection);
        setServiceKey(connection?.default_service_key ?? "");
        setStaffKey(connection?.default_staff_key ?? "");
      } catch {
        if (!cancelled) setProConnection(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [businessId, proEnabled]);

  const webhookUrl =
    settings && typeof window !== "undefined"
      ? `${window.location.origin}/api/webhooks/setmore?business=${settings.business_id}&token=${settings.webhook_secret}`
      : "";

  async function copy(which: "url" | "secret", value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(which);
    } catch {
      setCopied(null);
    }
  }

  function feedMessage(feed: SavePayload["feed"]): string {
    if (feed.kind === "refreshed") return t("feedRefreshed", { count: feed.events ?? 0 });
    if (feed.kind === "cleared") return t("feedCleared");
    if (feed.kind === "not_modified") return t("feedNotModified");
    if (feed.kind === "error") return t("feedError", { detail: feed.detail ?? "" });
    return t("feedSkipped");
  }

  async function savePro() {
    setProSaving(true);
    setBanner(null);
    try {
      const res = await fetch("/api/integrations/setmore/connection", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId,
          refreshToken,
          defaultServiceKey: serviceKey,
          defaultStaffKey: staffKey
        })
      });
      const json = (await res.json()) as { data?: { connection?: ProConnection | null } };
      if (!res.ok || !json.data?.connection) {
        setBanner(t("proSaveError"));
        setBannerTone("warn");
        return;
      }
      setProConnection(json.data.connection);
      setRefreshToken("");
      setBanner(t("proConnected"));
      setBannerTone("ok");
    } catch {
      setBanner(t("proSaveError"));
      setBannerTone("warn");
    } finally {
      setProSaving(false);
    }
  }

  async function disconnectPro() {
    setProSaving(true);
    setBanner(null);
    try {
      const res = await fetch("/api/integrations/setmore/connection", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId })
      });
      if (!res.ok) {
        setBanner(t("proSaveError"));
        setBannerTone("warn");
        return;
      }
      setProConnection(null);
      setRefreshToken("");
      setServiceKey("");
      setStaffKey("");
      setBanner(t("proDisconnected"));
      setBannerTone("ok");
    } catch {
      setBanner(t("proSaveError"));
      setBannerTone("warn");
    } finally {
      setProSaving(false);
    }
  }

  async function save() {
    setSaving(true);
    setBanner(null);
    try {
      const res = await fetch("/api/integrations/setmore", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId,
          bookingPageUrl,
          disableNativeBooking: disableNative,
          icalFeedUrl
        })
      });
      const json = (await res.json()) as { data?: SavePayload; error?: { message?: string } };
      if (!res.ok || !json.data) {
        setBanner(json.error?.message || t("saveError"));
        setBannerTone("warn");
        return;
      }
      setSettings(json.data.settings);
      setBookingPageUrl(json.data.settings.booking_page_url ?? "");
      setIcalFeedUrl(json.data.settings.ical_feed_url ?? "");
      setDisableNative(json.data.settings.disable_native_booking);
      const note = json.data.nativePageError ? ` ${t("nativePageError")}` : "";
      setBanner(`${t("saved")} ${feedMessage(json.data.feed)}${note}`);
      setBannerTone(json.data.feed.kind === "error" || json.data.nativePageError ? "warn" : "ok");
    } catch {
      setBanner(t("saveError"));
      setBannerTone("warn");
    } finally {
      setSaving(false);
    }
  }

  async function runTest() {
    setTesting(true);
    setBanner(null);
    try {
      const res = await fetch("/api/integrations/setmore/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId })
      });
      const json = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        setBanner(json.error?.message || t("testError"));
        setBannerTone("warn");
        return;
      }
      setBanner(t("testOk"));
      setBannerTone("ok");
      setSettings((prev) => (prev ? { ...prev, last_webhook_at: new Date().toISOString() } : prev));
    } catch {
      setBanner(t("testError"));
      setBannerTone("warn");
    } finally {
      setTesting(false);
    }
  }

  return (
    <Card>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-parchment">{t("title")}</h3>
          <p className="text-xs text-parchment/50 mt-1">{t("intro")}</p>
        </div>
        <Badge
          variant={
            isActive(settings) || (proConnection?.is_active && proConnection.has_refresh_token)
              ? "success"
              : "neutral"
          }
        >
          {isActive(settings) || (proConnection?.is_active && proConnection.has_refresh_token)
            ? t("statusConnected")
            : t("statusNotConnected")}
        </Badge>
      </div>

      {banner ? (
        <p className={`text-xs mt-3 ${bannerTone === "ok" ? "text-claw-green" : "text-spark-orange"}`}>
          {banner}
        </p>
      ) : null}

      {loading ? <p className="text-xs text-parchment/50 mt-4">{t("loading")}</p> : null}

      <div className="mt-4 space-y-3 text-xs text-parchment/70">
        <p>
          <span className="font-semibold text-parchment">{t("freeTitle")}</span> {t("freeBody")}
        </p>
        <p>
          <span className="font-semibold text-parchment">{t("proTitle")}</span>{" "}
          {proEnabled ? t("proFormIntro") : t("proBody")}
        </p>
        {proEnabled ? (
          <div className="space-y-3 rounded-md border border-parchment/10 p-3">
            {proConnection?.is_active && proConnection.has_refresh_token ? (
              <p className="text-xs text-claw-green">{t("proConnected")}</p>
            ) : null}
            <label className="block text-xs text-parchment/50" htmlFor="setmore-refresh-token">
              {t("proRefreshLabel")}
            </label>
            <input
              id="setmore-refresh-token"
              className={inputClass}
              type="password"
              value={refreshToken}
              placeholder={proConnection?.has_refresh_token ? t("proRefreshSaved") : t("proRefreshPlaceholder")}
              onChange={(event) => setRefreshToken(event.target.value)}
              autoComplete="off"
            />
            <label className="block text-xs text-parchment/50" htmlFor="setmore-service-key">
              {t("proServiceLabel")}
            </label>
            <input
              id="setmore-service-key"
              className={inputClass}
              value={serviceKey}
              onChange={(event) => setServiceKey(event.target.value)}
            />
            <p className="text-xs text-parchment/50">{t("proServiceHint")}</p>
            <label className="block text-xs text-parchment/50" htmlFor="setmore-staff-key">
              {t("proStaffLabel")}
            </label>
            <input
              id="setmore-staff-key"
              className={inputClass}
              value={staffKey}
              onChange={(event) => setStaffKey(event.target.value)}
            />
            <p className="text-xs text-parchment/50">{t("proStaffHint")}</p>
            <div className="flex gap-2">
              <Button type="button" disabled={proSaving} onClick={() => void savePro()}>
                {t("proConnect")}
              </Button>
              {proConnection ? (
                <Button type="button" variant="secondary" disabled={proSaving} onClick={() => void disconnectPro()}>
                  {t("proDisconnect")}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
        <p>{t("dedicatedNote")}</p>
      </div>

      <div className="mt-5 space-y-3">
        <label className="block text-xs text-parchment/50" htmlFor="setmore-booking-url">
          {t("bookingLabel")}
        </label>
        <input
          id="setmore-booking-url"
          className={inputClass}
          value={bookingPageUrl}
          placeholder={t("bookingPlaceholder")}
          onChange={(event) => setBookingPageUrl(event.target.value)}
        />
        <p className="text-xs text-parchment/50">{t("bookingHint")}</p>
        <label className="flex items-start gap-2 text-xs text-parchment/80">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={disableNative}
            onChange={(event) => setDisableNative(event.target.checked)}
          />
          <span>
            <span className="font-semibold text-parchment">{t("disableLabel")}</span>
            <span className="block text-parchment/50 mt-1">{t("disableHint")}</span>
          </span>
        </label>
      </div>

      <div className="mt-6 space-y-3">
        <h4 className="text-sm font-semibold text-parchment">{t("webhookTitle")}</h4>
        <p className="text-xs text-parchment/60">{t("webhookBody")}</p>
        <label className="block text-xs text-parchment/50">{t("webhookUrl")}</label>
        <div className="flex gap-2">
          <input className={inputClass} readOnly value={webhookUrl} />
          <Button type="button" variant="secondary" onClick={() => void copy("url", webhookUrl)}>
            {copied === "url" ? t("copied") : t("copy")}
          </Button>
        </div>
        <label className="block text-xs text-parchment/50">{t("secretLabel")}</label>
        <div className="flex gap-2">
          <input className={inputClass} readOnly value={settings?.webhook_secret ?? ""} />
          <Button
            type="button"
            variant="secondary"
            onClick={() => void copy("secret", settings?.webhook_secret ?? "")}
          >
            {copied === "secret" ? t("copied") : t("copy")}
          </Button>
        </div>
        <p className="text-xs text-parchment/60 whitespace-pre-line">{t("zapierSteps")}</p>
        <p className="text-xs text-parchment/60">{t("fields")}</p>
        <p className="text-xs text-parchment/60">{t("signatureNote")}</p>
        <Button type="button" variant="secondary" disabled={testing || !settings} onClick={() => void runTest()}>
          {testing ? t("testing") : t("test")}
        </Button>
        <p className="text-xs text-parchment/50">{t("testHint")}</p>
      </div>

      <div className="mt-6 space-y-3">
        <h4 className="text-sm font-semibold text-parchment">{t("icalTitle")}</h4>
        <p className="text-xs text-parchment/60">{t("icalHint")}</p>
        <input
          className={inputClass}
          value={icalFeedUrl}
          placeholder={t("icalPlaceholder")}
          onChange={(event) => setIcalFeedUrl(event.target.value)}
        />
        <p className="text-xs text-parchment/50">{t("icalLag")}</p>
      </div>

      <div className="mt-5">
        <Button type="button" disabled={saving || loading} onClick={() => void save()}>
          {saving ? t("saving") : t("save")}
        </Button>
      </div>
    </Card>
  );
}
