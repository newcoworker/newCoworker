/**
 * Owner-facing WhatsApp conversation index, the platform-filtered twin of
 * /dashboard/messenger (threads open in the shared conversation view).
 * Reached via a sidebar item that only renders once the business has an
 * ACTIVE WhatsApp connection; direct URL access without one gets a
 * friendly "connect WhatsApp first" state instead of a 404.
 */

import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { redirect } from "next/navigation";
import { resolveActiveBusinessId } from "@/lib/dashboard/active-business";
import { getAuthUser } from "@/lib/auth";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { Card } from "@/components/ui/Card";
import { listMessengerConversationPage } from "@/lib/messenger/db";
import { ChannelIndexList } from "@/components/dashboard/ChannelIndexList";
import { messengerIndexRow } from "@/components/dashboard/channel-index-rows";
import { getPublicWhatsAppConnection } from "@/lib/db/whatsapp-connections";
import { getNotificationPreferences } from "@/lib/db/notification-preferences";
import { smsReachability } from "@/lib/phone/deliverability";

export const dynamic = "force-dynamic";

export default async function DashboardWhatsAppPage() {
  const t = await getTranslations("dashboard.pages");
  const user = await getAuthUser();
  if (!user) redirect("/login?redirectTo=/dashboard/whatsapp");
  if (!user.email) redirect("/login?redirectTo=/dashboard/whatsapp");

  const db = await createSupabaseServiceClient();
  const activeBusinessId = await resolveActiveBusinessId(user);
  const { data: businesses } = await db
    .from("businesses")
    .select("id, name")
    .in("id", activeBusinessId ? [activeBusinessId] : [])
    .limit(1);

  const business = businesses?.[0] ?? null;

  const header = (
    <div>
      <h1 className="text-2xl font-bold text-parchment">{t("whatsappTitle")}</h1>
      <p className="text-sm text-parchment/50 mt-1">
        {t("whatsappSubtitle")}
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

  const connection = await getPublicWhatsAppConnection(business.id).catch(() => null);
  if (!connection?.is_active) {
    return (
      <div className="space-y-6 max-w-4xl">
        {header}
        <Card>
          <div className="text-center py-8">
            <p className="text-parchment/60 mb-2">
              Connect WhatsApp Business first to chat with leads here.
            </p>
            <p className="text-xs text-parchment/40 mb-4">
              Once connected, every WhatsApp message lands here, your coworker replies
              within seconds, and AiFlows can message contacts on WhatsApp too.
            </p>
            <Link
              href="/dashboard/integrations/whatsapp"
              className="inline-block rounded-lg bg-claw-green text-deep-ink px-5 py-2.5 font-semibold text-sm hover:bg-claw-green/90 transition-colors"
            >
              Connect WhatsApp →
            </Link>
          </div>
        </Card>
      </div>
    );
  }

  const conversations = await listMessengerConversationPage(business.id, {
    platform: "whatsapp"
  });

  // Owner-alert nudge: this tenant is connected here, yet their alert phone
  // is one SMS cannot reach (non-NANP: our long codes cannot originate
  // international SMS) and urgent alerts still ride the SMS leg. Point them
  // at the "WhatsApp instead of SMS" preference. A prefs read failure just
  // hides the nudge.
  const prefs = await getNotificationPreferences(business.id).catch(() => null);
  const alertPhone = prefs?.phone_number?.trim() || null;
  const showSmsNudge =
    alertPhone !== null &&
    smsReachability(alertPhone) !== "nanp" &&
    !(prefs?.whatsapp_replaces_sms ?? false);

  return (
    <div className="space-y-6 max-w-4xl">
      {header}

      {showSmsNudge ? (
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-parchment/70">{t("whatsappSmsNudge")}</p>
            <Link
              href="/dashboard/notifications"
              className="shrink-0 text-sm text-signal-teal hover:underline"
            >
              {t("whatsappSmsNudgeCta")}
            </Link>
          </div>
        </Card>
      ) : null}

      <ChannelIndexList
        businessId={business.id}
        rows={conversations.rows.map((conversation) => messengerIndexRow(conversation, null))}
        initialCursor={conversations.nextCursor}
        hrefBase="/dashboard/messenger"
        endpoint="messenger"
        platform="whatsapp"
        emptyTitle="No conversations yet."
        emptyDetail={`When someone messages your WhatsApp number${
          connection.display_phone_number ? ` (${connection.display_phone_number})` : ""
        }, the conversation appears here and your coworker replies automatically.`}
        labels={{
          loading: t("listLoadingMore"),
          failed: t("listLoadFailed"),
          end: t("listEnd")
        }}
      />
    </div>
  );
}
