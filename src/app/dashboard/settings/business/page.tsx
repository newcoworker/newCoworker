import { getTranslations } from "next-intl/server";
import { BusinessBasicsForms } from "@/components/dashboard/BusinessBasicsForms";
import { BusinessProfileForm } from "@/components/dashboard/BusinessProfileForm";
import { DialHeadroomCard } from "@/components/dashboard/DialHeadroomCard";
import { LeadFollowUpCard } from "@/components/dashboard/LeadFollowUpCard";
import { getBusinessConfig } from "@/lib/db/configs";
import {
  HQ_QUESTIONNAIRE_PATH,
  HQ_QUIET_HOURS,
  HQ_SIGNUP_PATH,
  hqDecayCadence,
  initialLeadFollowUpTimezone,
  parseLeadFollowUpCadence
} from "@/lib/follow-up/cadence";
import { siteUrl } from "@/lib/marketing/site-url";
import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";
import { OwnerProfileForm } from "@/components/dashboard/OwnerProfileForm";
import { ServicesManager } from "@/components/dashboard/ServicesManager";
import { getBusinessTelnyxSettings } from "@/lib/db/telnyx-routes";
import { parseBusinessHours } from "@/lib/business-profile/profile";
import { loadSettingsContext, SettingsPageShell } from "../_shared";

export const dynamic = "force-dynamic";

export default async function BusinessSettingsPage() {
  const t = await getTranslations("dashboard.settings");
  const { business, isOwner } = await loadSettingsContext();
  const telnyxSettings = business ? await getBusinessTelnyxSettings(business.id) : null;
  const config = business ? await getBusinessConfig(business.id) : null;
  const savedCadence = parseLeadFollowUpCadence(config?.lead_follow_up_cadence);
  const isHq = business?.id === HQ_BUSINESS_ID;
  const hqSchedule = isHq ? hqDecayCadence() : null;

  return (
    <SettingsPageShell
      title={t("hubBusinessTitle")}
      blurb={t("businessPageBlurb")}
    >
      <BusinessBasicsForms
        businessName={business?.name ?? ""}
        businessTimezone={business?.timezone ?? null}
      />

      {business && isOwner && (
        <OwnerProfileForm
          initialOwnerName={business.owner_name ?? null}
          initialPhone={business.phone ?? null}
        />
      )}

      {business && (
        <DialHeadroomCard
          businessId={business.id}
          initialHeadroom={telnyxSettings?.voice_outbound_dial_headroom ?? null}
        />
      )}

      {business && (
        <LeadFollowUpCard
          businessId={business.id}
          initialPreset={savedCadence?.preset ?? hqSchedule?.preset ?? "first_week"}
          initialSender={savedCadence?.senderFirstName ?? hqSchedule?.senderFirstName ?? ""}
          initialSignupUrl={savedCadence?.signupUrl ?? (isHq ? siteUrl(HQ_SIGNUP_PATH) : "")}
          initialOnboardingUrl={
            savedCadence?.onboardingUrl ?? (isHq ? siteUrl(HQ_QUESTIONNAIRE_PATH) : "")
          }
          initialTimezone={initialLeadFollowUpTimezone({
            savedTimezone: savedCadence?.quietHours.timezone,
            isHq,
            businessTimezone: business.timezone
          })}
          initialResumeAt={
            savedCadence?.quietHours.resumeAt ?? (isHq ? HQ_QUIET_HOURS.resumeAt : "08:00")
          }
          initialNoSendAfter={
            savedCadence?.quietHours.noSendAfter ?? (isHq ? HQ_QUIET_HOURS.noSendAfter : "20:00")
          }
        />
      )}

      {business && (
        <BusinessProfileForm
          initialAddress={business.address ?? null}
          initialBusinessType={business.business_type ?? null}
          initialHours={parseBusinessHours(business.business_hours ?? null)}
        />
      )}

      {business && <ServicesManager />}
    </SettingsPageShell>
  );
}
