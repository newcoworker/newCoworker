import { processWebhookFlowEvent } from "@/lib/ai-flows/webhook-events";
import {
  CLINIC_SHEETS_BUSINESS_ID,
  CLINIC_SHEETS_SOURCE,
  loadClinicSheetTargets,
  type ClinicSheetTarget
} from "@/lib/clinic-sheets/config";
import {
  clinicSheetsAccessToken,
  clinicSheetsKeyFromEnv,
  readClinicSheetTab,
  type ClinicSheetReadStage,
  type ClinicSheetTokenCache
} from "@/lib/clinic-sheets/read";
import { parseClinicSheetRows, type ClinicSheetPatient } from "@/lib/clinic-sheets/rows";
import { recordFailure, recordSystemLog } from "@/lib/db/system-logs";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

type Db = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

type ClinicSheetPollSkip = "overlap" | "backoff";

export type ClinicSheetPollResult = {
  configured: boolean;
  sheets: number;
  baselined: number;
  enqueued: number;
  failed: number;
  /** Set when this tick did not read Sheets. Null when the poll ran or the key is missing. */
  skipped: ClinicSheetPollSkip | null;
};

type PollDeps = {
  keyJson?: string | null;
  fetchImpl?: typeof fetch;
  db?: Db;
  nowMs?: number;
  targets?: readonly ClinicSheetTarget[];
  enqueue?: typeof processWebhookFlowEvent;
  log?: typeof recordSystemLog;
  sleepImpl?: (ms: number) => Promise<void>;
  /** Added to the 60 second 429 pause. Production draws 0..15000. */
  backoffJitterMs?: () => number;
};

const CLINIC_SHEET_POLL_GATE_ID = 1;
const BACKOFF_FLOOR_MS = 60_000;
const BACKOFF_JITTER_MS = 15_000;

/** One token shared by later polls in this isolate, until it is near expiry. */
const clinicSheetTokenCache: ClinicSheetTokenCache = { current: null };

type ClaimedPoll = { ok: true; token: string; tabTitles: unknown };
type SkippedPoll = { ok: false; skipped: ClinicSheetPollSkip };
type FailedClaim = { ok: false; error: string };
type ClaimResult = ClaimedPoll | SkippedPoll | FailedClaim;

/**
 * One pass over the clinic sheets. The first successful read of a sheet
 * marks every patient already on it as seen and does not call. A later row
 * with a new phone is handed to the clinic-sheet flow. A failed read,
 * including the robot being removed from the share, is logged and does not
 * move the baseline. A Sheets HTTP 500 is retried inside the read. A 429
 * stores a not-before time and this pass stops, so the next ticks skip
 * until that time. Overlapping ticks skip without reading.
 */
export async function pollClinicSheets(deps: PollDeps = {}): Promise<ClinicSheetPollResult> {
  const log = deps.log ?? recordSystemLog;
  const key = clinicSheetsKeyFromEnv(
    deps.keyJson === undefined ? process.env.CLINIC_SHEETS_SA_KEY_JSON : deps.keyJson
  );
  const result: ClinicSheetPollResult = {
    configured: Boolean(key),
    sheets: 0,
    baselined: 0,
    enqueued: 0,
    failed: 0,
    skipped: null
  };
  if (!key) {
    await log({
      businessId: CLINIC_SHEETS_BUSINESS_ID,
      source: "clinic_sheet",
      level: "error",
      event: "clinic_sheet_not_configured",
      message: "Clinic sheet reader has no service account key"
    });
    return result;
  }

  const db = deps.db ?? (await createSupabaseServiceClient());
  const enqueue = deps.enqueue ?? processWebhookFlowEvent;
  // Targets come from the clinic_sheet_targets table, each carrying its
  // location id and timezone. Injected targets are the test seam only.
  let targets: readonly ClinicSheetTarget[];
  if (deps.targets) {
    targets = deps.targets;
  } else {
    const loaded = await loadClinicSheetTargets(db);
    if (!loaded.ok) {
      result.failed = 1;
      await log({
        businessId: CLINIC_SHEETS_BUSINESS_ID,
        source: "clinic_sheet",
        level: "error",
        event: "clinic_sheet_targets_failed",
        message: "Clinic sheet poll could not read its targets",
        payload: { detail: loaded.error }
      });
      return result;
    }
    targets = loaded.targets;
  }
  result.sheets = targets.length;
  const claim = await claimClinicSheetPoll(db);
  if (!claim.ok) {
    if ("error" in claim) {
      result.failed = 1;
      await log({
        businessId: CLINIC_SHEETS_BUSINESS_ID,
        source: "clinic_sheet",
        level: "error",
        event: "clinic_sheet_poll_claim_failed",
        message: "Clinic sheet poll could not claim its lease",
        payload: { detail: claim.error }
      });
    } else {
      result.skipped = claim.skipped;
    }
    return result;
  }

  const titles = tabTitleMap(claim.tabTitles);
  let titlesDirty = false;
  let rateLimited = false;
  const clinics: Array<{ clinic_name: string; rows: number; tab: string }> = [];

  try {
    const now = deps.nowMs ?? Date.now();
    const tokenResult = await clinicSheetsAccessToken({
      key,
      fetchImpl: deps.fetchImpl,
      nowMs: now,
      sleepImpl: deps.sleepImpl,
      cache: clinicSheetTokenCache
    });
    if (!tokenResult.ok) {
      result.failed += 1;
      await recordFailure(
        {
          businessId: CLINIC_SHEETS_BUSINESS_ID,
          source: "clinic_sheet",
          event: "clinic_sheet_read_failed",
          message: readFailureMessage(tokenResult.status, tokenResult.stage),
          payload: {
            status: tokenResult.status,
            stage: tokenResult.stage,
            detail: tokenResult.detail
          }
        },
        undefined,
        db
      );
      if (tokenResult.status === 429) {
        await noteBackoff(db, now, deps.backoffJitterMs, log);
      }
      return result;
    }

    for (const target of targets) {
      const cacheKey = tabCacheKey(target.spreadsheetId, target.sheetGid);
      const read = await readClinicSheetTab({
        key,
        spreadsheetId: target.spreadsheetId,
        sheetGid: target.sheetGid,
        fetchImpl: deps.fetchImpl,
        nowMs: now,
        sleepImpl: deps.sleepImpl,
        token: tokenResult.token,
        knownTitle: titles[cacheKey]
      });
      if (!read.ok) {
        result.failed += 1;
        // recordFailure, not a hard error: this poll runs about once a minute,
        // and the read already retried a transient Sheets 500. The first miss
        // in the window is a warning. A repeat is an error, because the next
        // minute has been and gone and new rows are still not being read.
        await recordFailure(
          {
            businessId: CLINIC_SHEETS_BUSINESS_ID,
            source: "clinic_sheet",
            event: "clinic_sheet_read_failed",
            message: readFailureMessage(read.status, read.stage),
            payload: {
              spreadsheet_id: target.spreadsheetId,
              sheet_gid: target.sheetGid,
              clinic_name: target.clinicName,
              status: read.status,
              stage: read.stage,
              detail: read.detail
            }
          },
          undefined,
          db
        );
        if (read.status === 429) {
          rateLimited = true;
          await noteBackoff(db, now, deps.backoffJitterMs, log);
          break;
        }
        continue;
      }
      if (titles[cacheKey] !== read.grid.title) {
        titles[cacheKey] = read.grid.title;
        titlesDirty = true;
      }

      if (read.truncated) {
        await log({
          businessId: CLINIC_SHEETS_BUSINESS_ID,
          source: "clinic_sheet",
          level: "warn",
          event: "clinic_sheet_read_truncated",
          message:
            "Clinic sheet grid is taller than the reader cap, so rows below the cap were not read",
          payload: {
            spreadsheet_id: target.spreadsheetId,
            sheet_gid: target.sheetGid,
            clinic_name: target.clinicName,
            tab_title: read.grid.title
          }
        });
      }

      const parsed = parseClinicSheetRows(read.grid.values, {
        require10Day: target.require10Day
      });
      if (!parsed.ok) {
        result.failed += 1;
        await log({
          businessId: CLINIC_SHEETS_BUSINESS_ID,
          source: "clinic_sheet",
          level: "error",
          event: "clinic_sheet_columns_unmatched",
          message:
            "Clinic sheet name or phone column was renamed, so this read was not applied",
          payload: {
            spreadsheet_id: target.spreadsheetId,
            sheet_gid: target.sheetGid,
            clinic_name: target.clinicName,
            tab_title: read.grid.title
          }
        });
        continue;
      }

      clinics.push({
        clinic_name: target.clinicName,
        rows: parsed.patients.length,
        tab: read.grid.title
      });

      const baseline = await claimBaseline(db, target);
      if (baseline === "error") {
        result.failed += 1;
        await logBaselineFailed(log, target);
        continue;
      }
      if (baseline === "new" || baseline === "finish") {
        const stored = await completeBaseline(db, target.spreadsheetId, target.sheetGid, parsed.patients);
        if (!stored) {
          if (baseline === "new") {
            await db
              .from("clinic_sheet_baselines")
              .delete()
              .eq("spreadsheet_id", target.spreadsheetId)
              .eq("sheet_gid", target.sheetGid)
              .eq("ready", false);
          }
          result.failed += 1;
          await logBaselineFailed(log, target);
          continue;
        }
        result.baselined += 1;
        await log({
          businessId: CLINIC_SHEETS_BUSINESS_ID,
          source: "clinic_sheet",
          level: "info",
          event: "clinic_sheet_baselined",
          message: `Clinic sheet baseline marked ${parsed.patients.length} existing patients as seen`,
          payload: {
            spreadsheet_id: target.spreadsheetId,
            sheet_gid: target.sheetGid,
            clinic_name: target.clinicName,
            patients: parsed.patients.length
          }
        });
        continue;
      }

      for (const patient of parsed.patients) {
        const already = await phoneAlreadySeen(db, target.spreadsheetId, patient.phoneE164);
        if (already === "error") {
          result.failed += 1;
          await log({
            businessId: CLINIC_SHEETS_BUSINESS_ID,
            source: "clinic_sheet",
            level: "error",
            event: "clinic_sheet_seen_failed",
            message: "Clinic sheet could not check whether a phone was already sent",
            payload: {
              spreadsheet_id: target.spreadsheetId,
              sheet_gid: target.sheetGid,
              clinic_name: target.clinicName
            }
          });
          continue;
        }
        if (already) continue;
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
                sheet_row: patient.sheetRow,
                sheet_tab: read.grid.title
              }
            },
            db,
            { origin: "internal" }
          );
        } catch {
          result.failed += 1;
          await logHandoffFailed(log, target);
          continue;
        }
        if (handed.tierBlocked || (handed.enqueued === 0 && handed.flowsMatched === 0)) {
          result.failed += 1;
          await logHandoffFailed(log, target);
          continue;
        }
        const fresh = await rememberPhone(db, target.spreadsheetId, patient.phoneE164);
        if (fresh === "error") {
          result.failed += 1;
          await log({
            businessId: CLINIC_SHEETS_BUSINESS_ID,
            source: "clinic_sheet",
            level: "error",
            event: "clinic_sheet_seen_failed",
            message: "Clinic sheet handed off a patient but could not record the phone",
            payload: {
              spreadsheet_id: target.spreadsheetId,
              sheet_gid: target.sheetGid,
              clinic_name: target.clinicName
            }
          });
          continue;
        }
        if (handed.enqueued > 0) result.enqueued += 1;
      }
    }

    if (titlesDirty) {
      const { error } = await db
        .from("clinic_sheet_poll_gate")
        .update({ tab_titles: titles })
        .eq("id", CLINIC_SHEET_POLL_GATE_ID);
      if (error) {
        await log({
          businessId: CLINIC_SHEETS_BUSINESS_ID,
          source: "clinic_sheet",
          level: "warn",
          event: "clinic_sheet_tab_cache_failed",
          message: "Clinic sheet poll could not remember a tab title",
          payload: { detail: error.message }
        });
      }
    }
    if (!rateLimited && clinics.length > 0) {
      await log({
        businessId: CLINIC_SHEETS_BUSINESS_ID,
        source: "clinic_sheet",
        level: "info",
        event: "clinic_sheet_poll_ok",
        message: `Clinic sheet poll read ${clinics.length} sheets and enqueued ${result.enqueued}`,
        payload: {
          baselined: result.baselined,
          enqueued: result.enqueued,
          failed: result.failed,
          clinics
        }
      });
    }
    return result;
  } finally {
    await releaseClinicSheetPoll(db, claim.token, log);
  }
}

function logBaselineFailed(
  log: typeof recordSystemLog,
  target: ClinicSheetTarget
): Promise<void> {
  return log({
    businessId: CLINIC_SHEETS_BUSINESS_ID,
    source: "clinic_sheet",
    level: "error",
    event: "clinic_sheet_baseline_failed",
    message: "Clinic sheet baseline could not be recorded",
    payload: {
      spreadsheet_id: target.spreadsheetId,
      sheet_gid: target.sheetGid,
      clinic_name: target.clinicName
    }
  });
}

function logHandoffFailed(
  log: typeof recordSystemLog,
  target: ClinicSheetTarget
): Promise<void> {
  return log({
    businessId: CLINIC_SHEETS_BUSINESS_ID,
    source: "clinic_sheet",
    level: "error",
    event: "clinic_sheet_handoff_failed",
    message: "Clinic sheet could not hand a new patient to the call flow, so the phone was not marked seen",
    payload: {
      spreadsheet_id: target.spreadsheetId,
      sheet_gid: target.sheetGid,
      clinic_name: target.clinicName
    }
  });
}

function readFailureMessage(status: number, stage: ClinicSheetReadStage): string {
  if (status === 401) {
    return "Clinic sheet read failed. The robot could not sign in to Google.";
  }
  if (status === 403 || status === 404) {
    return "Clinic sheet read failed. The robot may have been removed from the share, or the spreadsheet is gone.";
  }
  if (status === 429) {
    return "Clinic sheet read failed. Google Sheets rate limited the robot.";
  }
  if (status >= 500) {
    return `Clinic sheet read failed. Google Sheets returned HTTP ${status} on the ${stage} request after retries.`;
  }
  return "Clinic sheet read failed";
}

async function claimBaseline(
  db: Db,
  target: ClinicSheetTarget
): Promise<"new" | "finish" | "existing" | "error"> {
  const { error } = await db.from("clinic_sheet_baselines").insert({
    spreadsheet_id: target.spreadsheetId,
    sheet_gid: target.sheetGid,
    ready: false
  });
  if (!error) return "new";
  if (error.code !== "23505") return "error";
  const { data, error: readError } = await db
    .from("clinic_sheet_baselines")
    .select("ready")
    .eq("spreadsheet_id", target.spreadsheetId)
    .eq("sheet_gid", target.sheetGid)
    .maybeSingle();
  if (readError || !data) return "error";
  return data.ready ? "existing" : "finish";
}

async function completeBaseline(
  db: Db,
  spreadsheetId: string,
  sheetGid: number,
  patients: ClinicSheetPatient[]
): Promise<boolean> {
  const stored = await rememberPhones(db, spreadsheetId, patients);
  if (!stored) return false;
  const { data, error } = await db
    .from("clinic_sheet_baselines")
    .update({ ready: true })
    .eq("spreadsheet_id", spreadsheetId)
    .eq("sheet_gid", sheetGid)
    .select("spreadsheet_id");
  return !error && Array.isArray(data) && data.length > 0;
}

async function rememberPhones(
  db: Db,
  spreadsheetId: string,
  patients: ClinicSheetPatient[]
): Promise<boolean> {
  if (patients.length === 0) return true;
  const { error } = await db.from("clinic_sheet_seen_phones").upsert(
    patients.map((patient) => ({
      spreadsheet_id: spreadsheetId,
      phone_e164: patient.phoneE164
    })),
    { onConflict: "spreadsheet_id,phone_e164", ignoreDuplicates: true }
  );
  return !error;
}

/** "new" when this phone was not already on the sheet. */
export async function phoneAlreadySeen(
  db: Db,
  spreadsheetId: string,
  phoneE164: string
): Promise<boolean | "error"> {
  const { data, error } = await db
    .from("clinic_sheet_seen_phones")
    .select("phone_e164")
    .eq("spreadsheet_id", spreadsheetId)
    .eq("phone_e164", phoneE164)
    .maybeSingle();
  if (error) return "error";
  return Boolean(data);
}

export async function rememberPhone(
  db: Db,
  spreadsheetId: string,
  phoneE164: string
): Promise<"new" | "seen" | "error"> {
  const { error } = await db.from("clinic_sheet_seen_phones").insert({
    spreadsheet_id: spreadsheetId,
    phone_e164: phoneE164
  });
  if (!error) return "new";
  if (error.code === "23505") return "seen";
  return "error";
}

function tabCacheKey(spreadsheetId: string, sheetGid: number): string {
  return `${spreadsheetId}:${sheetGid}`;
}

function tabTitleMap(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, title] of Object.entries(value)) {
    if (typeof title === "string" && title.trim()) out[key] = title;
  }
  return out;
}

function parseClaim(data: unknown): ClaimResult {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { ok: false, error: "Clinic sheet poll claim returned nothing" };
  }
  const row = data as Record<string, unknown>;
  if (row.claimed === true) {
    if (typeof row.token !== "string" || row.token.length === 0) {
      return { ok: false, error: "Clinic sheet poll claim returned no token" };
    }
    return { ok: true, token: row.token, tabTitles: row.tab_titles };
  }
  if (row.claimed === false) {
    return { ok: false, skipped: row.skip_reason === "backoff" ? "backoff" : "overlap" };
  }
  return { ok: false, error: "Clinic sheet poll claim returned nothing" };
}

async function claimClinicSheetPoll(db: Db): Promise<ClaimResult> {
  try {
    const { data, error } = await db.rpc("claim_clinic_sheet_poll");
    if (error) return { ok: false, error: error.message };
    return parseClaim(data);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function backoffExtraMs(jitter: (() => number) | undefined): number {
  return jitter ? jitter() : Math.floor(Math.random() * (BACKOFF_JITTER_MS + 1));
}

async function noteBackoff(
  db: Db,
  nowMs: number,
  jitter: (() => number) | undefined,
  log: typeof recordSystemLog
): Promise<void> {
  const notBefore = new Date(nowMs + BACKOFF_FLOOR_MS + backoffExtraMs(jitter)).toISOString();
  const { error } = await db
    .from("clinic_sheet_poll_gate")
    .update({ not_before: notBefore })
    .eq("id", CLINIC_SHEET_POLL_GATE_ID);
  if (error) {
    await log({
      businessId: CLINIC_SHEETS_BUSINESS_ID,
      source: "clinic_sheet",
      level: "error",
      event: "clinic_sheet_backoff_failed",
      message: "Clinic sheet poll could not store the rate-limit pause",
      payload: { detail: error.message }
    });
  }
}

async function releaseClinicSheetPoll(
  db: Db,
  token: string,
  log: typeof recordSystemLog
): Promise<void> {
  try {
    const { data, error } = await db.rpc("release_clinic_sheet_poll", { p_token: token });
    if (error || data !== true) {
      await log({
        businessId: CLINIC_SHEETS_BUSINESS_ID,
        source: "clinic_sheet",
        level: "warn",
        event: "clinic_sheet_poll_release_failed",
        message: "Clinic sheet poll could not release its lease",
        payload: { detail: error ? error.message : "token did not match" }
      });
    }
  } catch (err) {
    await log({
      businessId: CLINIC_SHEETS_BUSINESS_ID,
      source: "clinic_sheet",
      level: "warn",
      event: "clinic_sheet_poll_release_failed",
      message: "Clinic sheet poll could not release its lease",
      payload: { detail: err instanceof Error ? err.message : String(err) }
    });
  }
}
