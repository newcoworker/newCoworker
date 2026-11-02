import { getTranslations } from "next-intl/server";
import { Card } from "@/components/ui/Card";
import { SmsOptOutsCard } from "@/components/dashboard/SmsOptOutsCard";
import { SmsShortLinksSettings } from "@/components/dashboard/SmsShortLinksSettings";
import { WebchatWidgetSettings } from "@/components/dashboard/WebchatWidgetSettings";
import { webchatAllowedForTier } from "@/lib/webchat/tier-gate";
import { getOrCreateWidgetSettings, getWidgetSettingsForBusiness } from "@/lib/webchat/db";
import { parseWidgetTheme } from "@/lib/webchat/settings-schema";
import { loadSettingsContext, SettingsPageShell } from "../_shared";

export const dynamic = "force-dynamic";

export default async function ChannelsSettingsPage() {
  const t = await getTranslations("dashboard.settings");
  const { business, db } = await loadSettingsContext();

  // Separate from the settings-context read: a missing column (preview
  // before the migration) must not blank this page. Unreadable means the
  // column defaults, shortening on with no exclusions. Same pattern as
  // the Marketing page's publish flags.
  let smsShorteningEnabled = true;
  let smsNeverShortenDomains: string[] = [];
  if (business) {
    const { data: flagRow, error: flagError } = await db
      .from("businesses")
      .select("sms_shortening_enabled, sms_never_shorten_domains")
      .eq("id", business.id)
      .maybeSingle();
    if (!flagError && flagRow) {
      const flags = flagRow as {
        sms_shortening_enabled?: boolean | null;
        sms_never_shorten_domains?: string[] | null;
      };
      smsShorteningEnabled = flags.sms_shortening_enabled !== false;
      smsNeverShortenDomains = Array.isArray(flags.sms_never_shorten_domains)
        ? flags.sms_never_shorten_domains.filter(
            (entry): entry is string => typeof entry === "string"
          )
        : [];
    }
  }

  // Website chat widget (Standard+). Mint-on-first-read whenever the tier
  // can actually use it, admin view-as included: the operator gets the same
  // configurable card the owner's first visit would have created.
  const webchatTierAllowed = webchatAllowedForTier(business?.tier);
  const widgetRow = business
    ? webchatTierAllowed
      ? await getOrCreateWidgetSettings(business.id)
      : await getWidgetSettingsForBusiness(business.id)
    : null;

  return (
    <SettingsPageShell
      title={t("hubChannelsTitle")}
      blurb={t("channelsPageBlurb")}
    >
      {business && (
        <WebchatWidgetSettings
          businessId={business.id}
          tierAllowed={webchatTierAllowed}
          initialSettings={
            widgetRow
              ? {
                  enabled: widgetRow.enabled,
                  publicKey: widgetRow.public_key,
                  allowedOrigins: widgetRow.allowed_origins ?? [],
                  requireContactForm: widgetRow.require_contact_form,
                  theme: parseWidgetTheme(widgetRow.theme)
                }
              : null
          }
        />
      )}

      <Card>
        <h2 className="text-sm font-semibold text-parchment mb-4">{t("channelsNotificationsTitle")}</h2>
        <p className="text-xs text-parchment/40">{t("channelsNotificationsBody")}</p>
        <a
          href="/dashboard/notifications"
          className="mt-4 inline-block text-sm text-claw-green hover:underline"
        >
          {t("channelsNotificationsCta")}
        </a>
      </Card>

      {business && (
        <SmsShortLinksSettings
          businessId={business.id}
          initialEnabled={smsShorteningEnabled}
          initialDomains={smsNeverShortenDomains}
        />
      )}

      {business && <SmsOptOutsCard businessId={business.id} />}
    </SettingsPageShell>
  );
}
