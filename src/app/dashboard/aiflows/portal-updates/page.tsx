import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { resolveActiveBusinessIdForAction } from "@/lib/dashboard/active-business";
import Link from "next/link";
import { getAuthUser } from "@/lib/auth";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { Card } from "@/components/ui/Card";

export const dynamic = "force-dynamic";

/**
 * Pending portal updates: the owner digest surface for the partner-portal
 * write-back. Lists every portal_updates row for the active business, most
 * recent first: posted, pending, skipped (missing link is the common one),
 * failed, and dry runs. A failed row names its error and its failure
 * screenshot path; a skipped row names the skip reason.
 */
export default async function PortalUpdatesPage() {
  const t = await getTranslations("dashboard.pages");
  const user = await getAuthUser();
  if (!user) redirect("/login?redirectTo=/dashboard/aiflows/portal-updates");
  if (!user.email) redirect("/login");

  const db = await createSupabaseServiceClient();
  const activeBusinessId = await resolveActiveBusinessIdForAction(user, "manage_aiflows");
  const { data: businesses } = await db
    .from("businesses")
    .select("id")
    .in("id", activeBusinessId ? [activeBusinessId] : [])
    .order("created_at", { ascending: false })
    .limit(1);
  const businessId = businesses?.[0]?.id ?? null;

  const [flagRow, rowsResult] = businessId
    ? await Promise.all([
        db
          .from("business_configs")
          .select("portal_status_writeback_enabled")
          .eq("business_id", businessId)
          .maybeSingle(),
        db
          .from("portal_updates")
          .select(
            "id, state, partner, reason, conversion_kind, reached, first_name, next_touch_at, status, attempts, last_error, screenshot_path, dry_run, created_at"
          )
          .eq("business_id", businessId)
          .order("created_at", { ascending: false })
          .limit(100)
      ])
    : [null, { data: null as unknown }];

  const enabled =
    (flagRow?.data as { portal_status_writeback_enabled?: unknown } | null)
      ?.portal_status_writeback_enabled === true;
  const rows = ((rowsResult?.data ?? []) as Array<Record<string, unknown>>).map((r) => ({
    id: String(r.id ?? ""),
    state: String(r.state ?? ""),
    partner: r.partner === null || r.partner === undefined ? "-" : String(r.partner),
    reason: String(r.reason ?? ""),
    conversionKind:
      r.conversion_kind === null || r.conversion_kind === undefined
        ? ""
        : String(r.conversion_kind),
    reached: r.reached === true,
    firstName: String(r.first_name ?? ""),
    nextTouchAt:
      r.next_touch_at === null || r.next_touch_at === undefined
        ? ""
        : String(r.next_touch_at),
    status: String(r.status ?? ""),
    attempts: typeof r.attempts === "number" ? r.attempts : 0,
    lastError:
      r.last_error === null || r.last_error === undefined ? "" : String(r.last_error),
    screenshotPath:
      r.screenshot_path === null || r.screenshot_path === undefined
        ? ""
        : String(r.screenshot_path),
    dryRun: r.dry_run === true,
    createdAt: String(r.created_at ?? "")
  }));
  const counts = {
    posted: rows.filter((r) => r.status === "posted").length,
    pending: rows.filter((r) => r.status === "pending" || r.status === "processing").length,
    skipped: rows.filter((r) => r.status === "skipped").length,
    failed: rows.filter((r) => r.status === "failed").length,
    dryRun: rows.filter((r) => r.status === "dry_run").length,
    superseded: rows.filter((r) => r.status === "superseded").length
  };

  return (
    <div className="max-w-4xl space-y-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-parchment">{t("portalUpdatesTitle")}</h1>
          <p className="mt-1 text-sm text-parchment/50">{t("portalUpdatesSubtitle")}</p>
        </div>
        <Link
          href="/dashboard/aiflows"
          className="text-sm text-signal-teal hover:underline sm:shrink-0 sm:whitespace-nowrap"
        >
          ← Back to AiFlows
        </Link>
      </div>

      <Card>
        <p className="text-sm text-parchment/80">
          {enabled ? t("portalUpdatesFlagOn") : t("portalUpdatesFlagOff")}
        </p>
        <p className="mt-1 text-sm text-parchment/50">
          {t("portalUpdatesCounts", {
            posted: counts.posted,
            pending: counts.pending,
            skipped: counts.skipped,
            failed: counts.failed,
            dryRun: counts.dryRun,
            superseded: counts.superseded
          })}
        </p>
      </Card>

      {rows.length === 0 ? (
        <Card>
          <p className="text-sm text-parchment/70">{t("portalUpdatesEmpty")}</p>
        </Card>
      ) : (
        <Card>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-parchment/40">
                  <th className="pb-1 font-normal">{t("portalUpdatesLead")}</th>
                  <th className="pb-1 font-normal">{t("portalUpdatesTransition")}</th>
                  <th className="pb-1 font-normal">{t("portalUpdatesPartner")}</th>
                  <th className="pb-1 font-normal">{t("portalUpdatesStatus")}</th>
                  <th className="pb-1 text-right font-normal">{t("portalUpdatesAttempts")}</th>
                  <th className="pb-1 font-normal">{t("portalUpdatesDetail")}</th>
                  <th className="pb-1 font-normal">{t("portalUpdatesNextTouch")}</th>
                  <th className="pb-1 font-normal">{t("portalUpdatesCreated")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="border-t border-parchment/10 align-top">
                    <td className="py-1 pr-2 text-parchment/80">
                      {r.firstName || "-"}
                      {r.reached ? "" : ` (${t("portalUpdatesNotReached")})`}
                    </td>
                    <td className="py-1 pr-2 text-parchment/70">
                      {r.state}
                      {r.conversionKind ? ` (${r.conversionKind})` : ""}
                      {r.dryRun ? ` (${t("portalUpdatesDryRun")})` : ""}
                    </td>
                    <td className="py-1 pr-2 text-parchment/70">{r.partner}</td>
                    <td className="py-1 pr-2 text-parchment/70">{r.status}</td>
                    <td className="py-1 pr-2 text-right text-parchment/70">{r.attempts}</td>
                    <td className="py-1 pr-2 text-parchment/70">
                      {r.lastError || r.reason}
                      {r.screenshotPath ? (
                        <span className="block text-xs text-parchment/40">
                          {r.screenshotPath}
                        </span>
                      ) : null}
                    </td>
                    <td className="py-1 pr-2 text-parchment/70">
                      {r.nextTouchAt ? r.nextTouchAt.slice(0, 10) : "-"}
                    </td>
                    <td className="py-1 text-parchment/70">
                      {r.createdAt ? r.createdAt.slice(0, 10) : "-"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
