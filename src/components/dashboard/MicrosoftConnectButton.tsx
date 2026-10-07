"use client";

import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/Button";

type Props = {
  businessId: string;
  /**
   * True only when the connect route would actually refuse: at the tier cap
   * AND with no Outlook row to reconnect.
   *
   * NOT simply "at cap". A reconnect consumes no seat, so the route lets an
   * at-cap owner through when they already hold an Outlook row. Disabling on
   * the cap alone would lock a Starter tenant (cap 1, one leftover nango
   * Outlook row) out of replacing that dead row, with the server happily
   * allowing what the UI forbids.
   */
  blocked: boolean;
};

/**
 * "Connect Outlook", the first-party OAuth entry point.
 *
 * Navigates rather than fetches: the connect route answers with a 302 to
 * login.microsoftonline.com, so the browser has to follow it. Same shape as
 * the Zoom card's connect action.
 *
 * An owner whose Outlook row is a leftover nango row uses this same button.
 * The callback flips that existing row to direct in place, keeping the row
 * id every AiFlow mailbox binding references. It does not call the old broker.
 */
export function MicrosoftConnectButton({ businessId, blocked }: Props) {
  const t = useTranslations("dashboard.integrationsWorkspace");

  function startConnect() {
    // Full document load: the connect route 302s to login.microsoftonline.com
    // (see the component docstring), so the browser must follow it natively.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = `/api/integrations/microsoft/connect?businessId=${encodeURIComponent(businessId)}`;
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
        {t("connectMicrosoft")}
      </Button>
      <p className="text-xs text-parchment/40">{t("connectMicrosoftHelp")}</p>
    </div>
  );
}
