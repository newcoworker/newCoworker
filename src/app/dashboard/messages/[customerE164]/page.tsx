/**
 * Single-customer SMS thread viewer. Server-rendered; mirrors the
 * dashboard-chat owner-scoped lookup (resolve business by caller email,
 * then read messages scoped by that business_id so a forged URL can't
 * surface another owner's thread).
 */

import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { resolveActiveBusinessId } from "@/lib/dashboard/active-business";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { getAuthUser } from "@/lib/auth";
import { phiAccessRequestContext, recordPhiAccess } from "@/lib/hipaa/access-log";
import { resolveDashboardOwnerEmail } from "@/lib/admin/view-as";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { Card } from "@/components/ui/Card";
import { listMessagesForCustomerPage, SMS_THREAD_PAGE_SIZE } from "@/lib/db/sms-history";
import { mapSmsLinksByOutboundLogIds, type SmsLinkView } from "@/lib/db/sms-links";
import {
  SmsThreadBubbles,
  SmsThreadHistory,
  SmsThreadMessageCount
} from "@/components/dashboard/SmsThreadHistory";
import { rcsChannelActiveForBusiness } from "@/lib/telnyx/messaging";
import { getCustomerMemory } from "@/lib/customer-memory/db";
import { resolveContactNames, type ContactName } from "@/lib/db/contact-names";
import { ContactReplyModeToggle } from "@/components/dashboard/ContactReplyModeToggle";
import { ContactNameEditor } from "@/components/dashboard/ContactNameEditor";
import { ContactLanguageEditor } from "@/components/dashboard/ContactLanguageEditor";
import { getContactLanguage } from "@/lib/db/contact-language";
import { SmsThreadComposer } from "@/components/dashboard/SmsThreadComposer";
import { DeleteItemButton } from "@/components/dashboard/DeleteItemButton";

export const dynamic = "force-dynamic";

// E.164 or a bare short code (lead sources like ReferralExchange text from
// 5-digit short codes; their threads are addressable too).
const e164Schema = z.string().regex(/^(\+[1-9]\d{6,15}|\d{3,8})$/);

export default async function SmsThreadPage({
  params
}: {
  params: Promise<{ customerE164: string }>;
}) {
  const t = await getTranslations("dashboard.pages");
  const { customerE164: rawSegment } = await params;
  // Next has already URL-decoded the segment, but defend against
  // double-encoding bugs upstream by re-decoding any residual %2B etc.
  const decoded = (() => {
    try {
      return decodeURIComponent(rawSegment);
    } catch {
      return rawSegment;
    }
  })();
  const parsed = e164Schema.safeParse(decoded);
  if (!parsed.success) notFound();
  const customerE164 = parsed.data;

  const user = await getAuthUser();
  if (!user) {
    redirect(`/login?redirectTo=/dashboard/messages/${encodeURIComponent(customerE164)}`);
  }
  if (!user.email) {
    redirect(`/login?redirectTo=/dashboard/messages/${encodeURIComponent(customerE164)}`);
  }

  // Admin view-as swaps in the impersonated tenant's owner email.
  const ownerEmail = (await resolveDashboardOwnerEmail(user)) ?? user.email;

  const db = await createSupabaseServiceClient();
  const activeBusinessId = await resolveActiveBusinessId(user);
  const { data: businesses } = await db
    .from("businesses")
    .select("id, name, hipaa_mode")
    .in("id", activeBusinessId ? [activeBusinessId] : [])
    .order("created_at", { ascending: false });

  const business = businesses?.[0] ?? null;
  if (!business) notFound();

  // The four reads are independent, one parallel group instead of four
  // serial awaits (for residency tenants each is a tunnel round-trip).
  const [threadPage, rcsEnabled, memory, contactMap, contactLanguage] = await Promise.all([
    listMessagesForCustomerPage(business.id, customerE164, { limit: SMS_THREAD_PAGE_SIZE }),
    rcsChannelActiveForBusiness(db, business.id),
    getCustomerMemory(business.id, customerE164).catch(() => null),
    resolveContactNames(business.id, [customerE164]).catch(
      () => new Map<string, ContactName>()
    ),
    getContactLanguage(business.id, customerE164).catch(() => ({
      preferred_language: null,
      language_source: null
    }))
  ]);
  const messages = threadPage.messages;
  if (messages.length === 0) notFound();
  // HIPAA 164.312(b): this workforce member read this contact's message
  // thread. After the notFound so the trail records threads actually shown.
  const phiCtx = await phiAccessRequestContext();
  await recordPhiAccess((business as { hipaa_mode?: boolean }).hipaa_mode, {
    businessId: business.id,
    userId: user.userId,
    userEmail: user.email,
    resource: "sms_thread",
    resourceId: customerE164,
    action: "view",
    ...phiCtx
  });
  const outboundLogIds = messages
    .map((m) => m.outboundLogId)
    .filter((id): id is string => Boolean(id));
  const linksByOutboundLog =
    outboundLogIds.length > 0
      ? await mapSmsLinksByOutboundLogIds(business.id, outboundLogIds, {
          includeClicks: true,
          client: db
        }).catch(() => new Map())
      : new Map();
  const linksByLogId: Record<string, SmsLinkView[]> = {};
  for (const [id, links] of linksByOutboundLog) linksByLogId[id] = links;
  const contact = contactMap.get(customerE164);
  const inboundLabel = contact
    ? contact.kind === "employee"
      ? `${contact.name} (employee)`
      : contact.kind === "owner"
        ? `${contact.name} (owner)`
        : contact.name
    : customerE164.startsWith("+")
      ? "Customer"
      : customerE164;

  return (
    <SmsThreadHistory
      businessId={business.id}
      customerE164={customerE164}
      initialMessages={messages}
      initialHasMore={threadPage.hasMore}
    >
    <div className="space-y-6 max-w-3xl">
      <div>
        <Link
          href="/dashboard/messages"
          className="text-xs text-parchment/60 hover:text-parchment transition-colors"
        >
          ← Back to text history
        </Link>
        <div className="mt-2 flex items-center justify-between gap-4">
          <h1 className="text-2xl font-bold text-parchment">{t("smsThreadTitle")}</h1>
          <DeleteItemButton
            url={`/api/dashboard/messages/${encodeURIComponent(customerE164)}?businessId=${encodeURIComponent(business.id)}`}
            confirmMessage="Delete this entire conversation from your history? The contact itself is kept."
            redirectTo="/dashboard/messages"
            label="Delete conversation"
          />
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-parchment/60">
          {/* A known contact links through to their profile page; a bare
              number with no contact row has no page to land on. */}
          {memory ? (
            <Link
              href={`/dashboard/customers/${encodeURIComponent(memory.customer_e164)}`}
              className="font-semibold text-parchment underline decoration-parchment/30 underline-offset-2 hover:text-claw-green transition-colors"
            >
              {contact?.name ?? customerE164}
            </Link>
          ) : (
            <span className="font-semibold text-parchment">
              {contact?.name ?? customerE164}
            </span>
          )}
          {contact?.kind === "employee" && (
            <span className="text-[10px] uppercase tracking-wide text-amber-300/80 bg-amber-300/10 rounded px-1.5 py-0.5">
              employee
            </span>
          )}
          {contact?.kind === "owner" && (
            <span className="text-[10px] uppercase tracking-wide text-signal-teal/90 bg-signal-teal/10 rounded px-1.5 py-0.5">
              owner
            </span>
          )}
          {contact && <span className="font-mono text-xs">{customerE164}</span>}
          <ContactNameEditor
            key={customerE164}
            businessId={business.id}
            e164={customerE164}
            currentName={contact?.name ?? null}
            hasOverride={Boolean(contact?.override)}
          />
          <ContactLanguageEditor
            customerE164={customerE164}
            initialLanguage={contactLanguage.preferred_language}
            initialSource={contactLanguage.language_source}
          />
          <span>·</span>
          <SmsThreadMessageCount />
        </div>
      </div>

      <SmsThreadBubbles
        businessId={business.id}
        inboundLabel={inboundLabel}
        linksByLogId={linksByLogId}
      />

      <Card padding="md">
        <SmsThreadComposer businessId={business.id} toE164={customerE164} rcsEnabled={rcsEnabled} />
      </Card>

      {/* Staff numbers are handled by the Staff texting settings, not the
          per-contact gate (the worker skips staff jobs), so hide the toggle. */}
      {contact?.kind !== "owner" && contact?.kind !== "employee" && (
        <ContactReplyModeToggle
          businessId={business.id}
          customerE164={memory?.customer_e164 ?? customerE164}
          initialMode={memory?.sms_reply_mode ?? "auto"}
        />
      )}
    </div>
    </SmsThreadHistory>
  );
}
