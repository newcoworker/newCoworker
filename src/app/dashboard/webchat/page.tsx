/**
 * Owner-facing website-chat-widget conversation index (Standard+).
 *
 * Mirrors the Texts index pattern (`/dashboard/messages`): server-component
 * list of visitor sessions with captured contact details, each linking into
 * the read-only transcript view. Starter tenants get an upgrade card, the
 * sidebar link stays visible as an upsell, same as Analytics.
 */

import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { resolveActiveBusinessId } from "@/lib/dashboard/active-business";
import { getAuthUser } from "@/lib/auth";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { Card } from "@/components/ui/Card";
import { ChannelIndexList } from "@/components/dashboard/ChannelIndexList";
import { webchatIndexRow } from "@/components/dashboard/channel-index-rows";
import { listWebchatSessionPage } from "@/lib/webchat/db";
import { webchatAllowedForTier } from "@/lib/webchat/tier-gate";

export const dynamic = "force-dynamic";

export default async function DashboardWebchatPage() {
  const t = await getTranslations("dashboard.pages");
  const user = await getAuthUser();
  if (!user) redirect("/login?redirectTo=/dashboard/webchat");
  if (!user.email) redirect("/login?redirectTo=/dashboard/webchat");

  const db = await createSupabaseServiceClient();
  const activeBusinessId = await resolveActiveBusinessId(user);
  const { data: businesses } = await db
    .from("businesses")
    .select("id, name, tier")
    .in("id", activeBusinessId ? [activeBusinessId] : [])
    .order("created_at", { ascending: false });

  const business = businesses?.[0] ?? null;

  const header = (
    <div>
      <h1 className="text-2xl font-bold text-parchment">{t("webchatTitle")}</h1>
      <p className="text-sm text-parchment/50 mt-1">
        {t("webchatSubtitle")}
      </p>
    </div>
  );

  if (!business) {
    return (
      <div className="space-y-6 max-w-4xl">
        {header}
        <Card>
          <div className="text-center py-8">
            <p className="text-parchment/60 mb-4">{t("noCoworker")}</p>
            <a
              href="/onboard"
              className="inline-block rounded-lg bg-claw-green text-deep-ink px-5 py-2.5 font-semibold text-sm hover:bg-claw-green/90 transition-colors"
            >{t("getStarted")}</a>
          </div>
        </Card>
      </div>
    );
  }

  if (!webchatAllowedForTier(business.tier)) {
    return (
      <div className="space-y-6 max-w-4xl">
        {header}
        <Card>
          <div className="text-center py-8">
            <p className="text-parchment/60 mb-2">
              The website chat widget is a Standard and Enterprise feature.
            </p>
            <p className="text-xs text-parchment/40 mb-4">
              Put your coworker on your own website: instant answers for visitors, every
              conversation captured as a lead.
            </p>
            <a
              href="/pricing"
              className="inline-block rounded-lg bg-claw-green text-deep-ink px-5 py-2.5 font-semibold text-sm hover:bg-claw-green/90 transition-colors"
            >
              Upgrade to Standard →
            </a>
          </div>
        </Card>
      </div>
    );
  }

  const sessions = await listWebchatSessionPage(business.id);

  return (
    <div className="space-y-6 max-w-4xl">
      <div className="flex items-start justify-between gap-4">
        {header}
        <a
          href="/dashboard/settings/channels"
          className="text-sm text-claw-green hover:underline shrink-0 mt-1"
        >
          Widget settings →
        </a>
      </div>

      <ChannelIndexList
        businessId={business.id}
        rows={sessions.rows.map(webchatIndexRow)}
        initialCursor={sessions.nextCursor}
        hrefFor={(id) => `/dashboard/webchat/${id}`}
        endpoint="webchat"
        emptyTitle="No web chats yet."
        emptyDetail="Enable the widget under Settings → Channels and paste the snippet into your website, visitor conversations will appear here."
        labels={{
          loading: t("listLoadingMore"),
          failed: t("listLoadFailed"),
          end: t("listEnd")
        }}
      />
    </div>
  );
}
