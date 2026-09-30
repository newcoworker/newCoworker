/**
 * After a clinic-sheet flow step finishes, tell the platform which check
 * column to fill. The platform holds the sheet robot key. This module only
 * decides and posts.
 */

export type ClinicSheetMarkKind = "welcome_email" | "called" | "texted";

export type ClinicSheetMarkTarget = {
  spreadsheetId: string;
  sheetGid: number;
  sheetRow: number;
  mark: ClinicSheetMarkKind;
};

function wholeNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return Number(value);
  return null;
}

function clinicSheetMarkKind(step: { type: string; to?: string }): ClinicSheetMarkKind | null {
  if (step.type === "send_email") return "welcome_email";
  if (step.type === "place_ai_call") return "called";
  if (step.type === "send_sms" && (step.to ?? "").includes("lead_phone")) return "texted";
  return null;
}

/** Null unless this completed step is a clinic-sheet email, call, or patient text. */
export function clinicSheetMarkTarget(
  trigger: Record<string, unknown>,
  step: { type: string; to?: string }
): ClinicSheetMarkTarget | null {
  if (trigger.from !== "clinic_google_sheet") return null;
  if (trigger.test_mode === true || trigger.test_mode === "true") return null;
  const mark = clinicSheetMarkKind(step);
  if (!mark) return null;
  const spreadsheetId = trigger.sheet_spreadsheet_id;
  const sheetGid = wholeNumber(trigger.sheet_gid);
  const sheetRow = wholeNumber(trigger.sheet_row);
  if (typeof spreadsheetId !== "string" || spreadsheetId.trim().length === 0) return null;
  if (sheetGid === null || sheetRow === null || sheetRow < 2) return null;
  return { spreadsheetId: spreadsheetId.trim(), sheetGid, sheetRow, mark };
}

export async function postClinicSheetMark(params: {
  baseUrl: string;
  secret: string;
  body: ClinicSheetMarkTarget;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const baseUrl = params.baseUrl.trim().replace(/\/$/, "");
  const secret = params.secret.trim();
  if (!baseUrl || !secret) return;
  const fetchImpl = params.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${baseUrl}/api/internal/clinic-sheet-mark`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`
      },
      body: JSON.stringify(params.body),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
      console.error("clinic sheet mark answered", res.status);
      await res.body?.cancel();
    }
  } catch (err) {
    console.error("clinic sheet mark unreachable", err);
  }
}
