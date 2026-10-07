"use client";

import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/Button";

type Props = {
  businessId: string;
  /**
   * True only when the connect route would actually refuse: at the tier cap AND
   * with no Google row to reconnect.
   *
   * NOT simply "at cap". A reconnect consumes no seat, so the route lets an
   * at-cap owner through when they already hold a Google row. Disabling on the
   * cap alone would lock a Starter tenant (cap 1, one leftover nango Google
   * row) out of replacing that dead row, with the server happily allowing
   * what the UI forbids.
   */
  blocked: boolean;
};

/**
 * "Connect Google", the first-party OAuth entry point for Gmail and Calendar.
 *
 * Navigates rather than fetches: the connect route answers with a 302 to
 * Google's consent screen, so the browser has to follow it. Same shape as the
 * Outlook and Zoom connect actions.
 *
 * An owner with a leftover nango Google row can use this: the callback flips
 * that existing row to direct in place, keeping the row id every AiFlow
 * mailbox binding references. It does not call the old broker.
 */
export function GoogleConnectButton({ businessId, blocked }: Props) {
  const t = useTranslations("dashboard.integrationsWorkspace");

  function startConnect() {
    // Full document load: the connect route 302s to Google's consent screen
    // (see the component docstring), so the browser must follow it natively.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = `/api/integrations/google/connect?businessId=${encodeURIComponent(businessId)}`;
  }

  return (
    <div className="space-y-1">
      <Button
        type="button"
        variant="primary"
        size="sm"
        onClick={startConnect}
        disabled={blocked}
      >
        {t("connectGoogle")}
      </Button>
      <p className="text-xs text-parchment/40">{t("connectGoogleHelp")}</p>
    </div>
  );
}
