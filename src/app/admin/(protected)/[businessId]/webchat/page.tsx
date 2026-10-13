/**
 * Admin review of a business's website-chat-widget conversations.
 *
 * Exists because a widget can run with NO tenant dashboard behind it: the
 * platform's own newcoworker.com chat is a direct-Gemini tenant nobody
 * logs into, so visitor transcripts must be reviewable from the admin
 * side. Mirrors the owner-facing /dashboard/webchat index (same db
 * helpers, same list shape); auth is the admin (protected) layout.
 */

import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";
import { getBusiness } from "@/lib/db/businesses";
import { ChannelIndexList } from "@/components/dashboard/ChannelIndexList";
import { webchatIndexRow } from "@/components/dashboard/channel-index-rows";
import { listWebchatSessionPage } from "@/lib/webchat/db";

export const dynamic = "force-dynamic";

export default async function AdminWebchatPage({
  params
}: {
  params: Promise<{ businessId: string }>;
}) {
  const t = await getTranslations("admin.pages");
  const tList = await getTranslations("dashboard.pages");
  const { businessId } = await params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(businessId)) {
    // Junk in the segment (a mistyped URL) must 404, not crash the page
    // when Postgres refuses the uuid cast.
    notFound();
  }
  const business = await getBusiness(businessId);
  if (!business) notFound();

  const sessions = await listWebchatSessionPage(businessId);

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <Link
          href={`/admin/${businessId}`}
          className="text-sm text-claw-green hover:underline"
        >
          ← Back to {business.name || "business"}
        </Link>
        <h1 className="text-2xl font-bold text-parchment mt-2">{t("tenantWebchatTitle")}</h1>
        <p className="text-sm text-parchment/50 mt-1">{t("tenantWebchatSubtitle")}</p>
      </div>

      <ChannelIndexList
        businessId={businessId}
        rows={sessions.rows.map(webchatIndexRow)}
        initialCursor={sessions.nextCursor}
        hrefFor={(id) => `/admin/${businessId}/webchat/${id}`}
        endpoint="webchat"
        emptyTitle="No web chat sessions yet."
        emptyDetail="Visitor conversations from this business's website widget show up here."
        labels={{
          loading: tList("listLoadingMore"),
          failed: tList("listLoadFailed"),
          end: tList("listEnd")
        }}
      />
    </div>
  );
}
