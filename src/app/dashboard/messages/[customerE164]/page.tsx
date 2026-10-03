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
import { ChatMarkdown, CHAT_TEXT_WRAP_CLASS } from "@/components/ui/ChatMarkdown";
import {
  listSmsThreadPage,
  SMS_THREAD_PAGE_SIZE,
  smsThreadBeforeCursor
} from "@/lib/db/sms-history";
import { mapSmsLinksByOutboundLogIds } from "@/lib/db/sms-links";
import { TrackedLinksPanel } from "@/components/dashboard/TrackedLinksPanel";
import { rcsChannelActiveForBusiness } from "@/lib/telnyx/messaging";
import { getCustomerMemory } from "@/lib/customer-memory/db";
import { resolveContactNames, type ContactName } from "@/lib/db/contact-names";
import { ContactReplyModeToggle } from "@/components/dashboard/ContactReplyModeToggle";
import { LocalDateTime } from "@/components/dashboard/LocalDateTime";
import { ContactNameEditor } from "@/components/dashboard/ContactNameEditor";
import { ContactLanguageEditor } from "@/components/dashboard/ContactLanguageEditor";
import { getContactLanguage } from "@/lib/db/contact-language";
import { SmsThreadComposer } from "@/components/dashboard/SmsThreadComposer";
import { smsSourceLabel } from "@/components/dashboard/sms-source-label";
import { ConversationScroll } from "@/components/dashboard/ConversationScroll";
import { DeleteItemButton } from "@/components/dashboard/DeleteItemButton";

export const dynamic = "force-dynamic";

// E.164 or a bare short code (lead sources like ReferralExchange text from
// 5-digit short codes; their threads are addressable too).
const e164Schema = z.string().regex(/^(\+[1-9]\d{6,15}|\d{3,8})$/);

export default async function SmsThreadPage({
  params,
  searchParams
}: {
  params: Promise<{ customerE164: string }>;
  searchParams: Promise<{ before?: string }>;
}) {
  const t = await getTranslations("dashboard.pages");
  const { customerE164: rawSegment } = await params;
  const { before: beforeRaw } = await searchParams;
  const before = smsThreadBeforeCursor(beforeRaw);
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
    listSmsThreadPage(business.id, customerE164, {
      limit: SMS_THREAD_PAGE_SIZE,
      before
    }),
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
  if (messages.length === 0) {
    // A cursor past the start of the thread is not an empty contact.
    if (before) redirect(`/dashboard/messages/${encodeURIComponent(customerE164)}`);
    notFound();
  }
  const oldest = messages[0]?.timestamp;
  const threadPath = `/dashboard/messages/${encodeURIComponent(customerE164)}`;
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
          <span>
            {messages.length} message{messages.length === 1 ? "" : "s"}
          </span>
        </div>
      </div>

      <Card padding="md">
        <ConversationScroll
          key={`${customerE164}:${before ?? "latest"}`}
          maxHeightClass="max-h-[60vh]"
          anchorBottom={!before}
          className="pr-1"
        >
        {before || threadPage.hasOlder ? (
          <div className="mb-4 flex items-center justify-between gap-3 text-xs">
            {before ? (
              <Link
                href={threadPath}
                className="text-parchment/60 hover:text-parchment transition-colors"
              >
                {t("smsThreadLatest")}
              </Link>
            ) : (
              <span />
            )}
            {threadPage.hasOlder && oldest ? (
              <Link
                href={`${threadPath}?before=${encodeURIComponent(oldest)}`}
                className="text-parchment/60 hover:text-parchment transition-colors"
              >
                {t("smsThreadEarlier")}
              </Link>
            ) : null}
          </div>
        ) : null}
        <ul className="space-y-4">
          {messages.map((m) => {
            const isInbound = m.direction === "inbound";
            return (
              <li
                key={m.id}
                className={[
                  "flex",
                  isInbound ? "justify-start" : "justify-end"
                ].join(" ")}
              >
                <div
                  className={[
                    "max-w-[85%] min-w-0 break-words rounded-2xl px-4 py-2.5 text-sm leading-relaxed",
                    CHAT_TEXT_WRAP_CLASS,
                    isInbound
                      ? "bg-parchment/10 text-parchment"
                      : "bg-claw-green/20 text-parchment"
                  ].join(" ")}
                >
                  <div className="text-[10px] uppercase tracking-wide text-parchment/50 mb-1 flex items-center gap-2">
                    <span>{isInbound ? inboundLabel : smsSourceLabel(m.source)}</span>
                    <span className="text-parchment/30 normal-case font-normal">
                      <LocalDateTime iso={m.timestamp} />
                    </span>
                    {m.channel === "rcs" && (
                      <span
                        className="text-[10px] uppercase tracking-wide text-sky-300/90 bg-sky-300/10 rounded px-1.5 py-0.5"
                        title="Delivered over RCS (rich messaging with SMS fallback)"
                      >
                        RCS
                      </span>
                    )}
                    {m.lastError ? (
                      <span className="text-[10px] uppercase tracking-wide text-amber-300/80">
                        delivery: {m.status}
                      </span>
                    ) : null}
                  </div>
                  <ChatMarkdown text={m.content} />
                  {!isInbound && m.outboundLogId && (linksByOutboundLog.get(m.outboundLogId)?.length ?? 0) > 0 && (
                    <TrackedLinksPanel
                      businessId={business.id}
                      mode="compact"
                      links={linksByOutboundLog.get(m.outboundLogId)!}
                    />
                  )}
                  {m.lastError ? (
                    <p className="mt-1 text-[10px] text-amber-200/80">
                      Last error: {m.lastError}
                    </p>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
        </ConversationScroll>
      </Card>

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
  );
}
