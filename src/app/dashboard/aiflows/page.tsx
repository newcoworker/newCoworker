import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { resolveActiveBusinessIdForAction } from "@/lib/dashboard/active-business";
import Link from "next/link";
import { getAuthUser } from "@/lib/auth";
import { resolveDashboardOwnerEmail } from "@/lib/admin/view-as";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { listAiFlows } from "@/lib/ai-flows/db";
import { webhooksAllowedForTier } from "@/lib/plans/webhooks";
import { outboundAiCallsAllowedForTier } from "@/lib/plans/outbound-ai-calls";
import { browseActionRefusal } from "@/lib/plans/browse-action";
import { listDismissedCardKeys } from "@/lib/dashboard/dismissed-cards";
import { Card } from "@/components/ui/Card";
import { AiFlowsManager } from "@/components/dashboard/AiFlowsManager";
import { calendlyDashboardPauseCopy } from "@/lib/calendly/reauth";
import { listConnectionReauthBannerState } from "@/lib/connections/reauth";

export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<{ edit?: string; adapt?: string }> };

export default async function AiFlowsPage({ searchParams }: Props) {
  const t = await getTranslations("dashboard.pages");
  const { edit, adapt } = await searchParams;

  const user = await getAuthUser();
  if (!user) redirect("/login?redirectTo=/dashboard/aiflows");
  if (!user.email) redirect("/login");

  // Admin view-as swaps in the impersonated tenant's owner email.
  const ownerEmail = (await resolveDashboardOwnerEmail(user)) ?? user.email;

  const db = await createSupabaseServiceClient();
  const activeBusinessId = await resolveActiveBusinessIdForAction(user, "manage_aiflows");
  const { data: businesses } = await db
    .from("businesses")
    .select("id, business_type, tier, vps_size, timezone")
    .in("id", activeBusinessId ? [activeBusinessId] : [])
    .order("created_at", { ascending: false })
    .limit(1);
  const businessId = businesses?.[0]?.id ?? null;
  const businessType = (businesses?.[0]?.business_type as string | null | undefined) ?? null;
  const businessTier = (businesses?.[0]?.tier as string | null | undefined) ?? null;
  const businessVpsSize = (businesses?.[0]?.vps_size as string | null | undefined) ?? null;
  const businessTimezone = (businesses?.[0]?.timezone as string | null | undefined) ?? null;
  const webhooksEnabled = webhooksAllowedForTier(businessTier);
  const outboundAiCallsEnabled = outboundAiCallsAllowedForTier(businessTier);
  const browseActionEnabled = browseActionRefusal(businessTier, businessVpsSize) === null;

  const flows = businessId ? await listAiFlows(businessId) : [];
  const tCalendly = await getTranslations("dashboard.calendlyReauth");
  const tConnection = await getTranslations("dashboard.connectionReauth");
  const paused = businessId ? await calendlyDashboardPauseCopy(businessId) : null;
  const calendlyPaused = paused ? tCalendly("pausedUntilReconnect") : null;
  const otherCalendarPaused = businessId
    ? (await listConnectionReauthBannerState(businessId)).find(
        (b) =>
          b.provider === "Acuity" ||
          b.provider === "Vagaro" ||
          b.provider === "CalDAV"
      )
    : null;
  const calendarPausedCopy =
    calendlyPaused ??
    (otherCalendarPaused
      ? tConnection("pausedUntilReconnect", { provider: otherCalendarPaused.provider })
      : null);
  // Dismissals are the signed-in user's own, so an admin in view-as sees the
  // cards they kept, not the tenant owner's choices.
  const dismissedCards = await listDismissedCardKeys(user.userId);

  return (
    <div className="max-w-4xl space-y-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-parchment">{t("aiflowsTitle")}</h1>
          <p className="mt-1 text-sm text-parchment/50">
            {t("aiflowsSubtitle")}
          </p>
        </div>
        {businessId && (
          <div className="flex flex-wrap items-center gap-4 text-sm sm:shrink-0 sm:flex-nowrap sm:whitespace-nowrap">
            <Link
              href="/dashboard/aiflows/guides/meta-leads"
              className="text-signal-teal hover:underline"
            >
              How to: Meta ad leads
            </Link>
            <Link
              href="/dashboard/aiflows/guides/instagram-leads"
              className="text-signal-teal hover:underline"
            >
              How to: Instagram prospects
            </Link>
            <Link
              href="/dashboard/aiflows/import-leads"
              className="text-signal-teal hover:underline"
            >
              Import leads
            </Link>
            <Link
              href="/dashboard/aiflows/library"
              className="text-signal-teal hover:underline"
            >
              Browse library
            </Link>
            <Link
              href="/dashboard/aiflows/runs"
              className="text-signal-teal hover:underline"
            >
              View runs →
            </Link>
          </div>
        )}
      </div>

      {!businessId ? (
        <Card>
          <p className="py-6 text-center text-sm text-parchment/60">
            Provision your coworker first to create AiFlows.
          </p>
          <a href="/onboard" className="block text-center text-sm text-signal-teal hover:underline">
            Get started →
          </a>
        </Card>
      ) : (
        <AiFlowsManager
          businessId={businessId}
          businessType={businessType}
          initialFlows={flows}
          initialEditId={edit ?? null}
          initialAdaptDraft={adapt === "1"}
          webhooksEnabled={webhooksEnabled}
          currentTier={businessTier}
          outboundAiCallsEnabled={outboundAiCallsEnabled}
          browseActionEnabled={browseActionEnabled}
          initialDismissedCards={dismissedCards}
          calendarPausedCopy={calendarPausedCopy}
          businessTimezone={businessTimezone}
        />
      )}
    </div>
  );
}
