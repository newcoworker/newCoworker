/**
 * BA Fitness clinic sheets the reader polls. The rows live in the
 * clinic_sheet_targets table, one per tab, each pointing at the
 * business_locations row whose timezone is that clinic's wall clock.
 * Tab identity is the spreadsheet id plus the sheet gid (the number in
 * the URL), so renaming a tab does not break the read. A new spreadsheet
 * id, or a renamed name or phone header, does.
 *
 * Clinic name is stored on the target row. The sheets do not have that
 * column.
 */
import type { createSupabaseServiceClient } from "@/lib/supabase/server";

type Db = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export const CLINIC_SHEETS_BUSINESS_ID = "d2d421a8-47ef-4a1d-b8af-7e86a02a95f1";

export const CLINIC_SHEETS_SOURCE = "clinic_google_sheet";

export type ClinicSheetTarget = {
  spreadsheetId: string;
  /** Google sheet id (gid in the URL), not the tab title. */
  sheetGid: number;
  clinicName: string;
  /** Dane only: send the row when column G is exactly "10-Day". */
  require10Day: boolean;
  /** business_locations row this sheet belongs to. */
  locationId: string;
  /** IANA zone of that location, or null to fall through to the business zone. */
  timezone: string | null;
};

export type ClinicSheetTargetsResult =
  | { ok: true; targets: ClinicSheetTarget[] }
  | { ok: false; error: string };

function parseTargetRow(row: unknown): ClinicSheetTarget | null {
  if (typeof row !== "object" || row === null || Array.isArray(row)) return null;
  const value = row as Record<string, unknown>;
  const spreadsheetId = value.spreadsheet_id;
  const clinicName = value.clinic_name;
  const locationId = value.location_id;
  if (
    typeof spreadsheetId !== "string" ||
    spreadsheetId.trim() === "" ||
    typeof clinicName !== "string" ||
    clinicName.trim() === "" ||
    typeof locationId !== "string" ||
    locationId.trim() === ""
  ) {
    return null;
  }
  const sheetGid =
    typeof value.sheet_gid === "number"
      ? value.sheet_gid
      : typeof value.sheet_gid === "string" && /^\d+$/.test(value.sheet_gid)
        ? Number(value.sheet_gid)
        : null;
  if (sheetGid === null || !Number.isInteger(sheetGid)) return null;
  if (typeof value.require_10_day !== "boolean") return null;
  const location = value.business_locations;
  let timezone: string | null = null;
  if (typeof location === "object" && location !== null && !Array.isArray(location)) {
    const zone = (location as Record<string, unknown>).timezone;
    if (typeof zone === "string" && zone.trim() !== "") timezone = zone;
    else if (zone !== null && zone !== undefined) return null;
  } else if (location !== null && location !== undefined) {
    return null;
  }
  return {
    spreadsheetId,
    sheetGid,
    clinicName,
    require10Day: value.require_10_day,
    locationId,
    timezone
  };
}

/**
 * Reads the clinic sheet targets for BA Fitness from the
 * clinic_sheet_targets table, with each row's location timezone joined
 * in. Service-role read, same posture as booking_pages. Fails closed:
 * a read error, a malformed row, or zero rows is an error, never a
 * silent empty poll, because zero targets would stop every clinic call
 * without a trace.
 */
export async function loadClinicSheetTargets(db: Db): Promise<ClinicSheetTargetsResult> {
  let data: unknown;
  try {
    const read = await db
      .from("clinic_sheet_targets")
      .select(
        "spreadsheet_id, sheet_gid, clinic_name, require_10_day, location_id, business_locations ( timezone )"
      )
      .eq("business_id", CLINIC_SHEETS_BUSINESS_ID)
      .order("clinic_name");
    if (read.error) return { ok: false, error: read.error.message };
    data = read.data;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!Array.isArray(data)) {
    return { ok: false, error: "Clinic sheet targets read returned no rows" };
  }
  const targets: ClinicSheetTarget[] = [];
  for (const row of data) {
    const target = parseTargetRow(row);
    if (!target) {
      return { ok: false, error: "Clinic sheet targets row did not match the expected shape" };
    }
    targets.push(target);
  }
  if (targets.length === 0) {
    return { ok: false, error: "No clinic sheet targets are configured" };
  }
  return { ok: true, targets };
}
