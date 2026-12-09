/**
 * Open knowledge conflicts on the dashboard home, one question per fact.
 *
 * Server component: reads the open rows and renders a card per conflict.
 * Nothing to answer renders nothing, so the dashboard stays unchanged for
 * tenants with no disagreements. A read failure also renders nothing, a
 * broken card must never blank the dashboard.
 */

import { getTranslations } from "next-intl/server";
import { logger } from "@/lib/logger";
import { listOpenConflicts } from "@/lib/knowledge-contradictions/store";
import { ownerConflictQuestion } from "@/lib/knowledge-contradictions/detect";
import { KnowledgeConflictList, type KnowledgeConflictView } from "./KnowledgeConflictCard";

export async function KnowledgeConflictsSection({
  businessId,
  isOwner
}: {
  businessId: string;
  /**
   * Whether the viewer is the business owner (an admin viewing as the
   * owner counts). The confirm API is owner-only, so a manager or
   * staff viewer must not see the question and a Confirm button that
   * can only fail with FORBIDDEN. Required, so no caller can forget
   * it and fail open.
   */
  isOwner: boolean;
}) {
  if (!isOwner) return null;
  const t = await getTranslations("dashboard.home.knowledgeConflictHeading");
  let rows: Awaited<ReturnType<typeof listOpenConflicts>> = [];
  try {
    rows = await listOpenConflicts(businessId);
  } catch (err) {
    logger.warn("dashboard: open knowledge conflicts read failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
  if (rows.length === 0) return null;
  const conflicts: KnowledgeConflictView[] = rows.map((row) => ({
    id: row.id,
    factKey: row.fact_key,
    factLabel: row.fact_label,
    kind: row.kind,
    question: ownerConflictQuestion({
      factKey: row.fact_key,
      factLabel: row.fact_label,
      kind: row.kind,
      values: row.values
    }),
    values: row.values,
    detectedAt: row.detected_at
  }));
  return (
    <div className="space-y-3">
      <div>
        <h2 className="text-lg font-bold text-parchment">{t("title")}</h2>
        <p className="mt-1 text-sm text-parchment/50">{t("subtitle")}</p>
        <p className="mt-1 text-sm text-parchment/70">{t("hint")}</p>
      </div>
      <KnowledgeConflictList conflicts={conflicts} />
    </div>
  );
}
