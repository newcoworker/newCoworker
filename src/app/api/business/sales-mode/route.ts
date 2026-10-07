/**
 * Memory page: turn sales mode on or off, and edit the playbook.
 *
 * Saving the generated text (or an empty box) stores null, so the
 * suggestion keeps tracking live prices and links. A real edit is kept.
 */
import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { patchBusinessConfig } from "@/lib/db/configs";
import { renderSalesPlaybook, salesPlaybookIsCustom, SALES_PLAYBOOK_MAX_CHARS } from "@/lib/sales-mode/playbook";
import { loadSalesModeState } from "@/lib/sales-mode/load";

export const runtime = "nodejs";

const bodySchema = z.object({
  businessId: z.string().uuid(),
  enabled: z.boolean(),
  playbook: z.string().max(SALES_PLAYBOOK_MAX_CHARS)
});

export async function POST(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const body = bodySchema.parse(await request.json());
    if (!user.isAdmin) await requireBusinessRole(body.businessId, "manage_settings");

    const state = await loadSalesModeState(body.businessId);
    const customized = salesPlaybookIsCustom(body.playbook, state.facts);
    const stored = customized ? body.playbook.trim() : null;
    await patchBusinessConfig(body.businessId, {
      sales_mode_enabled: body.enabled,
      sales_playbook: stored
    });

    return successResponse({
      enabled: body.enabled,
      playbook: stored ?? renderSalesPlaybook(state.facts),
      customized
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
