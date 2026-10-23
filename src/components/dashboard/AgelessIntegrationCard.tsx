"use client";

/**
 * Ageless AI card. The owner saves an API key and, when the portal shows
 * one, the API base URL. Both are per business. The webhook URL is ours:
 * paste it into Ageless if the portal asks where to send new contacts.
 * Polling stays off until Ageless publishes the list endpoint.
 */
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";

type Connection = {
  business_id: string;
  has_api_key: boolean;
  api_base_url: string | null;
  webhook_token: string;
  is_active: boolean;
  last_webhook_at: string | null;
  last_poll_at: string | null;
  last_poll_status: string | null;
};

type Payload = {
  connection: Connection | null;
  pollingPublished: boolean;
};

const inputClass =
  "w-full rounded-md bg-ink-black/40 border border-parchment/15 px-3 py-2 text-sm " +
  "text-parchment placeholder:text-parchment/30 focus:outline-none focus:border-signal-teal/60";

export function AgelessIntegrationCard({ businessId }: { businessId: string }) {
  const t = useTranslations("dashboard.integrationsAgeless");
  const [connection, setConnection] = useState<Connection | null>(null);
  const [pollingPublished, setPollingPublished] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [apiBaseUrl, setApiBaseUrl] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);
  const [bannerTone, setBannerTone] = useState<"ok" | "warn">("warn");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/integrations/ageless?businessId=${businessId}`);
        const json = (await res.json()) as { data?: Payload };
        if (cancelled) return;
        if (!res.ok || !json.data) {
          setBanner(t("loadError"));
          setBannerTone("warn");
          return;
        }
        setConnection(json.data.connection);
        setPollingPublished(json.data.pollingPublished);
        setApiBaseUrl(json.data.connection?.api_base_url ?? "");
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

  const webhookUrl =
    connection && typeof window !== "undefined"
      ? `${window.location.origin}/api/webhooks/ageless?business=${connection.business_id}&token=${connection.webhook_token}`
      : "";

  async function save() {
    setSaving(true);
    setBanner(null);
    try {
      const res = await fetch("/api/integrations/ageless", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId,
          apiKey,
          apiBaseUrl: apiBaseUrl.trim() ? apiBaseUrl.trim() : null
        })
      });
      const json = (await res.json()) as { data?: Payload; error?: { message?: string } };
      if (!res.ok || !json.data?.connection) {
        setBanner(json.error?.message || t("saveError"));
        setBannerTone("warn");
        return;
      }
      setConnection(json.data.connection);
      setPollingPublished(json.data.pollingPublished);
      setApiKey("");
      setApiBaseUrl(json.data.connection.api_base_url ?? "");
      setBanner(t("saved"));
      setBannerTone("ok");
    } catch {
      setBanner(t("saveError"));
      setBannerTone("warn");
    } finally {
      setSaving(false);
    }
  }

  async function disconnect() {
    if (!window.confirm(t("disconnectConfirm"))) return;
    setSaving(true);
    setBanner(null);
    try {
      const res = await fetch("/api/integrations/ageless", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId })
      });
      if (!res.ok) {
        setBanner(t("saveError"));
        setBannerTone("warn");
        return;
      }
      setConnection(null);
      setApiKey("");
      setApiBaseUrl("");
      setBanner(t("disconnected"));
      setBannerTone("ok");
    } catch {
      setBanner(t("saveError"));
      setBannerTone("warn");
    } finally {
      setSaving(false);
    }
  }

  async function copyUrl() {
    try {
      await navigator.clipboard.writeText(webhookUrl);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  const status = !connection
    ? t("statusNotConnected")
    : connection.is_active
      ? t("statusConnected")
      : t("statusPaused");

  return (
    <Card className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-parchment">{t("title")}</h2>
        <Badge variant={connection?.is_active ? "success" : "neutral"}>{status}</Badge>
      </div>
      {loading ? <p className="text-sm text-parchment/60">{t("loading")}</p> : null}
      {banner ? (
        <p className={bannerTone === "ok" ? "text-sm text-claw-green" : "text-sm text-spark-orange"}>
          {banner}
        </p>
      ) : null}
      <p className="text-sm text-parchment/70">{t("intro")}</p>
      <p className="text-sm text-parchment/70">{t("flowHint")}</p>

      {connection && webhookUrl ? (
        <div className="space-y-2">
          <p className="text-sm font-medium text-parchment">{t("webhookTitle")}</p>
          <p className="text-xs text-parchment/50">{t("webhookHint")}</p>
          <p className="break-all rounded-md bg-ink-black/40 px-3 py-2 font-mono text-xs text-parchment/80">
            {webhookUrl}
          </p>
          <Button type="button" variant="secondary" size="sm" onClick={() => void copyUrl()}>
            {copied ? t("copied") : t("copyUrl")}
          </Button>
          <p className="text-xs text-parchment/45">
            {t("lastWebhook")}: {connection.last_webhook_at ?? t("never")}
          </p>
          <p className="text-xs text-parchment/45">
            {t("lastPoll")}: {connection.last_poll_at ?? t("never")}
            {connection.last_poll_status ? ` (${connection.last_poll_status})` : ""}
          </p>
        </div>
      ) : null}

      <label className="block space-y-1">
        <span className="text-sm text-parchment">{t("apiKeyLabel")}</span>
        <input
          className={inputClass}
          type="password"
          autoComplete="off"
          value={apiKey}
          placeholder={connection?.has_api_key ? t("apiKeySaved") : t("apiKeyPlaceholder")}
          onChange={(event) => setApiKey(event.target.value)}
        />
      </label>
      <label className="block space-y-1">
        <span className="text-sm text-parchment">{t("apiBaseLabel")}</span>
        <input
          className={inputClass}
          type="url"
          value={apiBaseUrl}
          placeholder={t("apiBasePlaceholder")}
          onChange={(event) => setApiBaseUrl(event.target.value)}
        />
        <span className="block text-xs text-parchment/45">{t("apiBaseHint")}</span>
      </label>
      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={() => void save()} loading={saving}>
          {saving ? t("saving") : t("save")}
        </Button>
        {connection ? (
          <Button type="button" variant="ghost" onClick={() => void disconnect()} disabled={saving}>
            {t("disconnect")}
          </Button>
        ) : null}
      </div>

      <div className="space-y-2 border-t border-parchment/10 pt-4">
        <p className="text-sm font-medium text-parchment">{t("portalTitle")}</p>
        <ul className="list-disc space-y-1 pl-5 text-sm text-parchment/70">
          <li>{t("portalBaseUrl")}</li>
          <li>{t("portalAuthHeader")}</li>
          <li>{t("portalListPath")}</li>
          <li>{t("portalSample")}</li>
          <li>{t("portalWebhook")}</li>
        </ul>
        <p className="text-sm text-parchment/70">
          {pollingPublished ? t("pollingReady") : t("pollingOff")}
        </p>
      </div>
    </Card>
  );
}
