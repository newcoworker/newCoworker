/**
 * Owner-facing Messenger/Instagram DM conversation index.
 *
 * Mirrors the Web chat index: server-component list of conversations with
 * captured contact details, each linking into the thread view. Reached
 * via a sidebar item that only renders once the business has an ACTIVE
 * Meta connection, direct URL access without one gets a friendly
 * "connect Facebook first" state instead of a 404.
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
import {
  messengerIndexRow,
  metaPageDisplayNames
} from "@/components/dashboard/channel-index-rows";
import { listPublicMetaConnections } from "@/lib/db/meta-connections";
import { messengerAllowedForTier } from "@/lib/messenger/tier-gate";

export const dynamic = "force-dynamic";

export default async function DashboardMessengerPage() {
  const t = await getTranslations("dashboard.pages");
  const user = await getAuthUser();
  if (!user) redirect("/login?redirectTo=/dashboard/messenger");
  if (!user.email) redirect("/login?redirectTo=/dashboard/messenger");

  const db = await createSupabaseServiceClient();
  const activeBusinessId = await resolveActiveBusinessId(user);
  const { data: businesses } = await db
    .from("businesses")
    .select("id, name, tier")
    .in("id", activeBusinessId ? [activeBusinessId] : [])
    .limit(1);

  const business = businesses?.[0] ?? null;

  const header = (
    <div>
      <h1 className="text-2xl font-bold text-parchment">{t("messengerTitle")}</h1>
      <p className="text-sm text-parchment/50 mt-1">
        {t("messengerSubtitle")}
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

  // Same gate as the sidebar, over EVERY connection: a paused first row
  // must not hide the inbox when a second Page is live. Paused (is_active
  // false) connections stop webhook routing and sends, so with no live
  // Page at all the inbox points back to Integrations.
  const connections = await listPublicMetaConnections(business.id).catch(() => []);
  const hasActiveConnection = connections.some(
    (connection) => connection.status === "active" && connection.is_active
  );
  if (!hasActiveConnection) {
    return (
      <div className="space-y-6 max-w-4xl">
        {header}
        <Card>
          <div className="text-center py-8">
            <p className="text-parchment/60 mb-2">
              Connect your Facebook Page first to chat with leads on Messenger.
            </p>
            <p className="text-xs text-parchment/40 mb-4">
              Once connected, every Messenger and Instagram DM lands here. On
              Standard and above, your coworker replies within seconds.
            </p>
            <Link
              href="/dashboard/integrations/meta"
              className="inline-block rounded-lg bg-claw-green text-deep-ink px-5 py-2.5 font-semibold text-sm hover:bg-claw-green/90 transition-colors"
            >
              Connect Facebook →
            </Link>
          </div>
        </Card>
      </div>
    );
  }

  const conversations = await listMessengerConversationPage(business.id);
  const aiAllowed = messengerAllowedForTier(
    (business as { tier?: string | null }).tier
  );
  // Page badge + filter (PR 6): every connected Page, labelled as the
  // owner named it, so a thread shows which Page it belongs to and the
  // list can narrow to one Page.
  const pageNames = metaPageDisplayNames(connections);
  const pages = connections.flatMap((connection) =>
    connection.page_id
      ? [
          {
            id: connection.page_id,
            label: pageNames.get(connection.page_id) ?? connection.page_id
          }
        ]
      : []
  );

  return (
    <div className="space-y-6 max-w-4xl">
      {header}
      {!aiAllowed ? (
        <Card>
          <div className="py-4 px-1">
            <p className="text-parchment/70 text-sm mb-1">
              Automatic replies are a Standard and Enterprise feature.
            </p>
            <p className="text-xs text-parchment/40 mb-3">
              Conversations still land here so you can reply yourself. Upgrade to
              have your coworker answer Messenger, Instagram, and WhatsApp DMs.
            </p>
            <a
              href="/pricing"
              className="inline-block rounded-lg bg-claw-green text-deep-ink px-5 py-2.5 font-semibold text-sm hover:bg-claw-green/90 transition-colors"
            >
              See plans
            </a>
          </div>
        </Card>
      ) : null}

      <ChannelIndexList
        businessId={business.id}
        rows={conversations.rows.map((row) =>
          messengerIndexRow(row, pageNames.get(row.page_id) ?? null)
        )}
        initialCursor={conversations.nextCursor}
        hrefBase="/dashboard/messenger"
        endpoint="messenger"
        emptyTitle="No conversations yet."
        emptyDetail={
          aiAllowed
            ? "When someone messages your Facebook Page (or Instagram account), the conversation appears here and your coworker replies automatically."
            : "When someone messages your Facebook Page (or Instagram account), the conversation appears here so you can reply. Automatic coworker replies need Standard or Enterprise."
        }
        pages={pages}
        labels={{
          loading: t("listLoadingMore"),
          failed: t("listLoadFailed"),
          end: t("listEnd")
        }}
      />
    </div>
  );
}
