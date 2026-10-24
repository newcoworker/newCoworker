"use client";

/**
 * Square connection card. Connect navigates the browser through OAuth.
 * Disconnect cancels open checkouts, then removes the grant.
 */

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";

type SquareConnectionView = {
  merchant_name: string | null;
  location_name: string | null;
  currency: string;
  is_active: boolean;
  needs_reauth: boolean;
} | null;

export function SquareIntegrationCard({
  businessId,
  initialConnection
}: {
  businessId: string;
  initialConnection: SquareConnectionView;
}) {
  const t = useTranslations("dashboard.integrationsSquare");
  const [connection, setConnection] = useState(initialConnection);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);

  const needsReconnect = !!connection && (connection.needs_reauth || !connection.is_active);
  const connected = !!connection && !needsReconnect;

  function connect() {
    // Full document load: the connect route 302s to Square's consent screen,
    // so the browser must follow it natively.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = `/api/integrations/square/connect?businessId=${encodeURIComponent(businessId)}`;
  }

  async function disconnect() {
    setBanner(null);
    setBusy(true);
    try {
      const res = await fetch("/api/integrations/square", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId })
      });
      if (res.ok) {
        setConnection(null);
        setBanner(t("disconnected"));
      } else {
        const json = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        setBanner(json?.error?.message ?? t("disconnectError"));
      }
    } catch {
      setBanner(t("disconnectError"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-parchment">{t("title")}</h3>
          <p className="mt-1 text-xs text-parchment/50">{t("intro")}</p>
        </div>
        <Badge
          className="whitespace-nowrap"
          variant={needsReconnect ? "high_load" : connected ? "success" : "neutral"}
        >
          {needsReconnect ? t("statusReconnect") : connected ? t("statusConnected") : t("statusNotConnected")}
        </Badge>
      </div>

      {banner ? <p className="mt-3 text-xs text-spark-orange">{banner}</p> : null}

      {connection ? (
        <div className="mt-4 space-y-2 text-xs text-parchment/70">
          {connection.merchant_name ? (
            <p>
              {t("merchant")}: <span className="text-parchment/90">{connection.merchant_name}</span>
            </p>
          ) : null}
          {connection.location_name ? (
            <p>
              {t("location")}: <span className="text-parchment/90">{connection.location_name}</span>
              {connection.currency ? ` (${connection.currency})` : ""}
            </p>
          ) : null}
          <p className="text-parchment/40">{t("disconnectHint")}</p>
          <div className="flex flex-wrap gap-2 pt-2">
            {needsReconnect ? (
              <Button type="button" onClick={connect}>
                {t("reconnect")}
              </Button>
            ) : null}
            <Button type="button" variant="secondary" disabled={busy} onClick={() => void disconnect()}>
              {busy ? t("disconnecting") : t("disconnect")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-4">
          <Button type="button" onClick={connect}>
            {t("connect")}
          </Button>
        </div>
      )}
    </Card>
  );
}
