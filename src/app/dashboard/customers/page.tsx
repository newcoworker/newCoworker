/**
 * Cross-channel customers index (Phase 4 of the customer memory plan).
 *
 * Server-rendered listing of every customer the business has
 * interacted with across SMS + voice. Source of truth is the
 * customer_memories table (one row per business+E.164). Each row
 * links to its detail page for the unified history view + per-row
 * controls (edit display name, edit pinned notes, delete).
 *
 * The first page is server-rendered. Search, sort, tags, owner, and
 * Smart Lists run in SQL across the whole directory, and the
 * list asks for the next page as the owner scrolls.
 */

import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { resolveActiveBusinessContext } from "@/lib/dashboard/active-business";
import { getAuthUser } from "@/lib/auth";
import { resolveDashboardOwnerEmail } from "@/lib/admin/view-as";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { Card } from "@/components/ui/Card";
import { loadContactDirectoryPage } from "@/lib/dashboard/contact-directory";
import { findDuplicateContactPairs } from "@/lib/customer-memory/dedup";
import { listTeamMembers } from "@/lib/db/employees";
import { resolveCallerEmployeeId } from "@/lib/db/caller-employee";
import { resolveImplicitContactOwner } from "@/lib/db/implicit-contact-owner";
import { listContactSegments } from "@/lib/segments/db";
import { AddCustomerForm } from "@/components/dashboard/AddCustomerForm";
import { DuplicateContactsCard } from "@/components/dashboard/DuplicateContactsCard";
import { CustomersList } from "@/components/dashboard/CustomersList";

export const dynamic = "force-dynamic";

export default async function DashboardCustomersPage() {
  const t = await getTranslations("dashboard.pages");
  const user = await getAuthUser();
  if (!user) redirect("/login?redirectTo=/dashboard/customers");
  if (!user.email) redirect("/login?redirectTo=/dashboard/customers");

  // Admin view-as swaps in the impersonated tenant's owner email.
  const ownerEmail = (await resolveDashboardOwnerEmail(user)) ?? user.email;

  const db = await createSupabaseServiceClient();
  const ctx = await resolveActiveBusinessContext(user);
  const activeBusinessId = ctx.businessId;
  const { data: businesses } = await db
    .from("businesses")
    .select("id, name")
    .in("id", activeBusinessId ? [activeBusinessId] : [])
    .order("created_at", { ascending: false });

  const business = businesses?.[0] ?? null;

  if (!business) {
    return (
      <div className="space-y-6 max-w-4xl">
        <div>
          <h1 className="text-2xl font-bold text-parchment">{t("customersTitle")}</h1>
          <p className="text-sm text-parchment/50 mt-1">
            {t("customersEmptySubtitle")}
          </p>
        </div>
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

  // Four independent reads, one round-trip wall-clock (previously
  // sequential):
  // - contacts: one unified list, every contact (customers + manual
  //   contacts) lives on the contacts table now, so a single query is the
  //   whole directory. The full directory (up to the cap) so Smart List
  //   chip counts evaluate over every contact, not just the recently
  //   active, an overdue/never-contacted list is exactly the rows a
  //   recency-ordered page would drop.
  // - duplicatePairs: same-email duplicate suggestions (owner-confirmed
  //   merges). Best-effort: a detection failure must never take down the
  //   directory page.
  // - segments: saved Smart Lists (one-click segments). Best-effort: the
  //   directory page must render even if the segments read fails.
  // - teamMembers: owner badges + the "owned by" filter show the roster
  //   member's NAME; one roster read covers every row (id → name).
  const [duplicatePairs, segments, teamMembers, viewerEmployeeId] = await Promise.all([
      findDuplicateContactPairs(business.id).catch(() => []),
      listContactSegments(business.id, db).catch(() => []),
      listTeamMembers(business.id, db).catch(() => []),
      // The roster member this login IS (never throws, null when unlinked).
      // Gates the per-row Claim buttons: no roster identity, no claim. The
      // REAL login's email on purpose, matching the claim endpoint's own
      // resolution, so admin view-as sees no button it could only 403 on.
      resolveCallerEmployeeId(business.id, user.email, db)
    ]);
  const directory = await loadContactDirectoryPage(business.id, {
    sort: "lastInteractionAt",
    dir: "desc",
    includeCounts: true,
    segments
  });
  // Smart List administration is manager+, same bar as the pipeline boards.
  const canManageSegments = ctx.role === "owner" || ctx.role === "manager";
  // One-person team whose only member is the owner: an unclaimed contact is
  // already theirs, so the owner badge and the "owned by" filter say so
  // instead of leaving the whole directory blank. Reuses the roster above.
  const implicitOwner = await resolveImplicitContactOwner(business.id, db, teamMembers);

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <h1 className="text-2xl font-bold text-parchment">{t("contactsTitle")}</h1>
        <p className="text-sm text-parchment/50 mt-1">
          {t("contactsSubtitle")}
        </p>
      </div>

      <AddCustomerForm businessId={business.id} />

      {duplicatePairs.length > 0 ? (
        <DuplicateContactsCard businessId={business.id} pairs={duplicatePairs} />
      ) : null}

      <CustomersList
        rows={directory.rows}
        businessId={business.id}
        segments={segments}
        owners={teamMembers.map((m) => ({ id: m.id, name: m.name }))}
        canManageSegments={canManageSegments}
        clipped={false}
        implicitOwner={implicitOwner}
        canClaim={viewerEmployeeId !== null}
        initialCursor={directory.nextCursor}
        segmentCounts={directory.segmentCounts}
        directoryTags={directory.tags}
      />
    </div>
  );
}
