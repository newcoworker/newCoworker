/**
 * Push ingest for one edited clinic-sheet row.
 *
 * The Apps Script on Brett's spreadsheets posts the row here. This path
 * does not call the Google Sheets API. The minute poll stays as the backup
 * for an edit this push misses, and for the first baseline of a tab.
 * A spreadsheet id and tab gid outside clinic_sheet_targets is rejected
 * with a 404 and logged, and nothing is enqueued.
 */
import { z } from "zod";
import { processWebhookFlowEvent } from "@/lib/ai-flows/webhook-events";
import {
  CLINIC_SHEETS_BUSINESS_ID,
  CLINIC_SHEETS_SOURCE,
  loadClinicSheetTargets,
  type ClinicSheetTarget
} from "@/lib/clinic-sheets/config";
import { phoneAlreadySeen, rememberPhone } from "@/lib/clinic-sheets/poll";
import { parseClinicSheetRows } from "@/lib/clinic-sheets/rows";
import { recordSystemLog, type SystemLogLevel } from "@/lib/db/system-logs";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { timingSafeEqualUtf8 } from "@/lib/timing-safe-utf8";

type Db = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const bodySchema = z.object({
  spreadsheetId: z.string().min(1),
  sheetGid: z.number().int(),
  sheetRow: z.number().int().positive(),
  headers: z.array(z.unknown()),
  values: z.array(z.unknown()),
  sheetTitle: z.string().optional()
});

type ClinicSheetPushResult =
  | {
      ok: true;
      data:
        | { enqueued: true }
        | {
            skipped: true;
            reason:
              | "columns_unmatched"
              | "not_a_patient"
              | "baseline_pending"
              | "already_seen"
              | "already_enqueued";
          };
    }
  | {
      ok: false;
      code: "UNAUTHORIZED" | "VALIDATION_ERROR" | "NOT_FOUND" | "INTERNAL_SERVER_ERROR";
      message: string;
    };

type PushDeps = {
  db?: Db;
  enqueue?: typeof processWebhookFlowEvent;
  log?: typeof recordSystemLog;
  /** Injected targets are the test seam. Otherwise the table is read. */
  targets?: readonly ClinicSheetTarget[];
};

/**
 * Fail closed when the env var is missing or empty. A presented secret is
 * compared as UTF-8 bytes so a length mismatch cannot throw and a matching
 * length cannot exit early on the first differing character.
 */
function secretOk(presented: string | null): boolean {
  const expected = process.env.CLINIC_SHEET_WEBHOOK_SECRET;
  if (!expected) return false;
  return timingSafeEqualUtf8(presented ?? "", expected);
}

function stringCell(value: unknown): string {
  return value == null ? "" : String(value);
}

function sheetPayload(target: ClinicSheetTarget, sheetRow: number): Record<string, unknown> {
  return {
    spreadsheet_id: target.spreadsheetId,
    sheet_gid: target.sheetGid,
    sheet_row: sheetRow,
    clinic_name: target.clinicName
  };
}

async function note(
  log: typeof recordSystemLog,
  level: SystemLogLevel,
  event: string,
  message: string,
  payload: Record<string, unknown>,
  db?: Db
): Promise<void> {
  const entry = {
    businessId: CLINIC_SHEETS_BUSINESS_ID,
    source: "clinic_sheet",
    level,
    event,
    message,
    payload
  };
  if (db) {
    await log(entry, db);
    return;
  }
  await log(entry);
}

async function baselineReady(
  db: Db,
  spreadsheetId: string,
  sheetGid: number
): Promise<boolean | "error"> {
  const { data, error } = await db
    .from("clinic_sheet_baselines")
    .select("ready")
    .eq("spreadsheet_id", spreadsheetId)
    .eq("sheet_gid", sheetGid)
    .maybeSingle();
  if (error) return "error";
  return data?.ready === true;
}

export async function ingestClinicSheetPush(
  input: { presentedSecret: string | null; body: unknown },
  deps: PushDeps = {}
): Promise<ClinicSheetPushResult> {
  const log = deps.log ?? recordSystemLog;
  const enqueue = deps.enqueue ?? processWebhookFlowEvent;
  if (!secretOk(input.presentedSecret)) {
    return { ok: false, code: "UNAUTHORIZED", message: "Invalid webhook secret" };
  }

  const parsed = bodySchema.safeParse(input.body);
  if (!parsed.success) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      message: parsed.error.issues[0].message
    };
  }

  // Targets come from the clinic_sheet_targets table, each carrying its
  // location id and timezone. Injected targets are the test seam only.
  // The client is created here only when the table has to be read; an
  // injected target list never touches the database.
  let targets: readonly ClinicSheetTarget[];
  let db: Db | undefined;
  if (deps.targets) {
    targets = deps.targets;
  } else {
    db = deps.db ?? (await createSupabaseServiceClient());
    const loaded = await loadClinicSheetTargets(db);
    if (!loaded.ok) {
      await note(
        log,
        "error",
        "clinic_sheet_targets_failed",
        "Clinic sheet webhook could not read its targets",
        {
          spreadsheet_id: parsed.data.spreadsheetId,
          sheet_gid: parsed.data.sheetGid,
          sheet_row: parsed.data.sheetRow
        },
        db
      );
      return {
        ok: false,
        code: "INTERNAL_SERVER_ERROR",
        message: "Could not read the clinic sheet targets"
      };
    }
    targets = loaded.targets;
  }

  const knownFile = targets.some(
    (target) => target.spreadsheetId === parsed.data.spreadsheetId
  );
  const target = targets.find(
    (candidate) =>
      candidate.spreadsheetId === parsed.data.spreadsheetId &&
      candidate.sheetGid === parsed.data.sheetGid
  );
  if (!target) {
    await note(
      log,
      "warn",
      "clinic_sheet_webhook_unknown_sheet",
      knownFile
        ? "Clinic sheet webhook rejected an unknown tab on a known spreadsheet"
        : "Clinic sheet webhook rejected an unknown spreadsheet",
      {
        spreadsheet_id: parsed.data.spreadsheetId,
        sheet_gid: parsed.data.sheetGid,
        sheet_row: parsed.data.sheetRow
      },
      db
    );
    return {
      ok: false,
      code: "NOT_FOUND",
      message: knownFile ? "Unknown spreadsheet tab" : "Unknown spreadsheet"
    };
  }

  const title = (parsed.data.sheetTitle ?? "").trim();
  const grid = [parsed.data.headers.map(stringCell), parsed.data.values.map(stringCell)];
  const rows = parseClinicSheetRows(grid, { require10Day: target.require10Day });
  const payload = sheetPayload(target, parsed.data.sheetRow);
  if (!rows.ok) {
    await note(
      log,
      "error",
      "clinic_sheet_webhook_columns_unmatched",
      "Clinic sheet webhook row did not match the name or phone columns",
      payload
    );
    return { ok: true, data: { skipped: true, reason: "columns_unmatched" } };
  }
  if (rows.patients.length === 0) {
    await note(
      log,
      "info",
      "clinic_sheet_webhook_skipped",
      "Clinic sheet webhook row was not a new patient",
      { ...payload, reason: "not_a_patient" }
    );
    return { ok: true, data: { skipped: true, reason: "not_a_patient" } };
  }

  // Reuses the client that read the targets, when one was created.
  db = db ?? deps.db ?? (await createSupabaseServiceClient());
  const patient = rows.patients[0];
  const ready = await baselineReady(db, target.spreadsheetId, target.sheetGid);
  if (ready === "error") {
    await note(
      log,
      "error",
      "clinic_sheet_webhook_baseline_failed",
      "Clinic sheet webhook could not check the tab baseline",
      payload,
      db
    );
    return {
      ok: false,
      code: "INTERNAL_SERVER_ERROR",
      message: "Could not check the clinic sheet baseline"
    };
  }
  if (!ready) {
    await note(
      log,
      "info",
      "clinic_sheet_webhook_skipped",
      "Clinic sheet webhook skipped a row because the tab baseline is not ready",
      { ...payload, reason: "baseline_pending" },
      db
    );
    return { ok: true, data: { skipped: true, reason: "baseline_pending" } };
  }

  const seen = await phoneAlreadySeen(db, target.spreadsheetId, patient.phoneE164);
  if (seen === "error") {
    await note(
      log,
      "error",
      "clinic_sheet_webhook_seen_failed",
      "Clinic sheet webhook could not check whether a phone was already sent",
      payload,
      db
    );
    return { ok: false, code: "INTERNAL_SERVER_ERROR", message: "Could not check seen phones" };
  }
  if (seen) {
    return { ok: true, data: { skipped: true, reason: "already_seen" } };
  }

  let handed: Awaited<ReturnType<typeof processWebhookFlowEvent>>;
  try {
    handed = await enqueue(
      CLINIC_SHEETS_BUSINESS_ID,
      {
        source: CLINIC_SHEETS_SOURCE,
        eventId: `clinic-sheet:${target.spreadsheetId}:${patient.phoneE164}`,
        data: {
          lead_name: patient.fullName,
          lead_phone: patient.phoneE164,
          lead_email: patient.email,
          clinic_name: target.clinicName,
          clinic_location_id: target.locationId,
          clinic_timezone: target.timezone,
          first_name: patient.firstName,
          last_name: patient.lastName,
          sheet_spreadsheet_id: target.spreadsheetId,
          sheet_gid: target.sheetGid,
          sheet_row: parsed.data.sheetRow,
          ingress: "webhook_push",
          ...(title ? { sheet_tab: title } : {})
        }
      },
      db,
      { origin: "internal" }
    );
  } catch {
    await note(
      log,
      "error",
      "clinic_sheet_webhook_handoff_failed",
      "Clinic sheet webhook could not hand the row to the call flow",
      payload,
      db
    );
    return { ok: false, code: "INTERNAL_SERVER_ERROR", message: "Flow handoff failed" };
  }
  if (handed.tierBlocked || (handed.enqueued === 0 && handed.flowsMatched === 0)) {
    await note(
      log,
      "error",
      "clinic_sheet_webhook_handoff_failed",
      "Clinic sheet webhook could not hand the row to the call flow",
      payload,
      db
    );
    return { ok: false, code: "INTERNAL_SERVER_ERROR", message: "Flow handoff failed" };
  }

  const remembered = await rememberPhone(db, target.spreadsheetId, patient.phoneE164);
  if (remembered === "error") {
    await note(
      log,
      "error",
      "clinic_sheet_webhook_seen_failed",
      "Clinic sheet webhook handed off a patient but could not record the phone",
      payload,
      db
    );
    return { ok: false, code: "INTERNAL_SERVER_ERROR", message: "Could not record the phone" };
  }
  if (handed.enqueued > 0) {
    await note(
      log,
      "info",
      "clinic_sheet_webhook_enqueued",
      `Clinic sheet webhook enqueued ${patient.fullName}`,
      payload,
      db
    );
    return { ok: true, data: { enqueued: true } };
  }
  await note(
    log,
    "info",
    "clinic_sheet_webhook_skipped",
    "Clinic sheet webhook row was already handed to the call flow",
    { ...payload, reason: "already_enqueued" },
    db
  );
  return { ok: true, data: { skipped: true, reason: "already_enqueued" } };
}
