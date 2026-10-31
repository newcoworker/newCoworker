/**
 * App-side entry for the lead follow-up schedule. The decision logic lives
 * in supabase/functions/_shared/follow_up_cadence.ts so the worker and this
 * app share one implementation.
 */
import { normalizeBusinessTimezone, resolveFlowEditorTimezone } from "@/lib/ai-flows/editor-timezone";
import { SALES_MODE_BRAND } from "@/lib/sales-mode/brand";
import { siteUrl } from "@/lib/marketing/site-url";
import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";
import {
  buildLeadFollowUpCadence,
  cadenceProblems,
  type CadenceQuietHours,
  type LeadFollowUpCadence
} from "../../../supabase/functions/_shared/follow_up_cadence";

export { parseLeadFollowUpCadence } from "../../../supabase/functions/_shared/follow_up_cadence";

export const HQ_QUIET_HOURS: CadenceQuietHours = {
  timezone: "America/Phoenix",
  resumeAt: "08:00",
  noSendAfter: "20:00"
};

export const HQ_QUESTIONNAIRE_PATH = "/onboard/questionnaire?tier=standard&period=biennial";
export const HQ_SIGNUP_PATH = "/signup";

/**
 * Timezone the lead follow-up form shows before the owner saves. A cadence
 * already on file keeps its zone. HQ stays on its Phoenix quiet hours.
 * Everyone else uses the business timezone, then America/New_York. Saving
 * the form must not stamp America/Phoenix onto a tenant that is not HQ.
 */
export function initialLeadFollowUpTimezone(args: {
  savedTimezone?: string | null;
  isHq: boolean;
  businessTimezone?: string | null;
}): string {
  const saved = normalizeBusinessTimezone(args.savedTimezone);
  if (saved) return saved;
  if (args.isHq) return HQ_QUIET_HOURS.timezone;
  return resolveFlowEditorTimezone({ businessTimezone: args.businessTimezone });
}

/** HQ's keep-following-up schedule. Copy stays Brian's even if a form posts other links. */
export function hqDecayCadence(quietHours: CadenceQuietHours = HQ_QUIET_HOURS): LeadFollowUpCadence {
  return buildLeadFollowUpCadence({
    preset: "decay_until_stop",
    brand: SALES_MODE_BRAND,
    senderFirstName: "Brian",
    signupUrl: siteUrl(HQ_SIGNUP_PATH),
    onboardingUrl: siteUrl(HQ_QUESTIONNAIRE_PATH),
    quietHours,
    nameVar: "lead_first_name"
  });
}

export function cadenceFromSettings(args: {
  businessId: string;
  preset: "first_week" | "decay_until_stop";
  brand: string;
  senderFirstName: string;
  signupUrl: string;
  onboardingUrl: string;
  quietHours: CadenceQuietHours;
}): { ok: true; cadence: LeadFollowUpCadence } | { ok: false; errors: string[] } {
  const cadence =
    args.businessId === HQ_BUSINESS_ID && args.preset === "decay_until_stop"
      ? hqDecayCadence(args.quietHours)
      : buildLeadFollowUpCadence({
          preset: args.preset,
          brand: args.brand,
          senderFirstName: args.senderFirstName,
          signupUrl: args.signupUrl,
          onboardingUrl: args.onboardingUrl,
          quietHours: args.quietHours
        });
  const errors = cadenceProblems(cadence);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, cadence };
}
