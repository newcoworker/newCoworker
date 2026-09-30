/**
 * Marks one clinic-sheet check column after a flow step finishes.
 * The ai-flow worker calls this. The sheet robot's key stays on the platform.
 *
 * Auth: `Authorization: Bearer <INTERNAL_CRON_SECRET>`.
 */
import { assertCronAuth } from "@/lib/cron-auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { markClinicSheetCell } from "@/lib/clinic-sheets/marks";
import { clinicSheetsKeyFromEnv } from "@/lib/clinic-sheets/read";
import type { ClinicSheetMark } from "@/lib/clinic-sheets/rows";

export const runtime = "nodejs";

const MARKS = new Set<ClinicSheetMark>(["welcome_email", "called", "texted"]);

function wholeNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return Number(value);
  return null;
}

export async function POST(request: Request): Promise<Response> {
  if (!assertCronAuth(request)) {
    return errorResponse("FORBIDDEN", "Invalid cron bearer", 403);
  }
  try {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const spreadsheetId = typeof body?.spreadsheetId === "string" ? body.spreadsheetId.trim() : "";
    const sheetGid = wholeNumber(body?.sheetGid);
    const sheetRow = wholeNumber(body?.sheetRow);
    const mark = body?.mark;
    const markOk = typeof mark === "string" && MARKS.has(mark as ClinicSheetMark);
    if (!spreadsheetId || sheetGid === null || sheetRow === null || sheetRow < 2 || !markOk) {
      return errorResponse("VALIDATION_ERROR", "Clinic sheet mark needs a spreadsheet, gid, row, and mark", 400);
    }
    const key = clinicSheetsKeyFromEnv(process.env.CLINIC_SHEETS_SA_KEY_JSON);
    if (!key) {
      return successResponse({ wrote: false, reason: "not_configured" });
    }
    const result = await markClinicSheetCell({
      key,
      spreadsheetId,
      sheetGid,
      sheetRow,
      mark: mark as ClinicSheetMark
    });
    if (!result.ok) {
      return errorResponse("INTERNAL_SERVER_ERROR", result.reason, 502);
    }
    return successResponse({ wrote: result.wrote, reason: result.reason ?? null });
  } catch (err) {
    return handleRouteError(err);
  }
}
