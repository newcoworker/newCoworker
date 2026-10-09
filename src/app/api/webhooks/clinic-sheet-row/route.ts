/**
 * POST /api/webhooks/clinic-sheet-row
 *
 * Push receiver for the BA Fitness clinic sheets. Each spreadsheet runs
 * scripts/clinic-sheets/clinic-sheet-webhook.gs on an installable onEdit
 * trigger. The X-Clinic-Sheet-Secret header is compared to
 * CLINIC_SHEET_WEBHOOK_SECRET. The minute poll remains the backup.
 */
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { ingestClinicSheetPush } from "@/lib/clinic-sheets/webhook";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;

export async function POST(request: Request): Promise<Response> {
  try {
    const result = await ingestClinicSheetPush({
      presentedSecret: request.headers.get("x-clinic-sheet-secret"),
      body: await request.json().catch(() => null)
    });
    if (result.ok) return successResponse(result.data);
    return errorResponse(result.code, result.message);
  } catch (err) {
    return handleRouteError(err);
  }
}
