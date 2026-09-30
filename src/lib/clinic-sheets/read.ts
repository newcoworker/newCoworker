import {
  fetchGoogleAccessToken,
  parseGcpServiceAccountKey,
  type GcpServiceAccountKey
} from "@/lib/google/bigquery";
import {
  CLINIC_SHEET_PAGE_ROWS,
  clinicSheetA1Range,
  clinicSheetRowLimit
} from "@/lib/clinic-sheets/rows";

/** Edit scope. Reads keep working. Writes need it, and a readonly token cannot mark cells. */
export const CLINIC_SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";

/** Transient Google failures tried before the poll records a failed read. */
const READ_ATTEMPTS = 3;

type SheetGrid = {
  title: string;
  values: string[][];
};

export type ClinicSheetReadStage = "token" | "metadata" | "values" | "gid";

export type SheetReadResult =
  | { ok: true; grid: SheetGrid; truncated: boolean }
  | { ok: false; status: number; detail: string; stage: ClinicSheetReadStage };

type ReadFailure = Extract<SheetReadResult, { ok: false }>;

type FetchImpl = typeof fetch;
type SleepFn = (ms: number) => Promise<void>;

type SheetProperties = {
  sheetId?: number;
  title?: string;
  gridProperties?: { rowCount?: number };
};

type SpreadsheetMeta = {
  sheets?: Array<{ properties?: SheetProperties }>;
};

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value);
}

function fail(stage: ClinicSheetReadStage, status: number, detail: string): ReadFailure {
  return { ok: false, status, detail: detail.slice(0, 300), stage };
}

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Status embedded by fetchGoogleAccessToken. Zero when the throw had no HTTP status. */
function httpStatus(detail: string): number {
  const match = /HTTP (\d{3})(?!\d)/.exec(detail);
  return match ? Number(match[1]) : 0;
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function retryDelayMs(failedAttempt: number): number {
  return 250 * 2 ** (failedAttempt - 1) + Math.floor(Math.random() * 100);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asObject(body: unknown): Record<string, unknown> {
  if (typeof body === "object" && body !== null) return body as Record<string, unknown>;
  return {};
}

/**
 * Retry a Sheets call. HTTP 408, 429, and 5xx, plus a throw with no status
 * (a dropped connection), are tried again. A 401, 403, or 404 returns on
 * the first attempt: those are not going to succeed by waiting.
 */
async function retryTransient<T extends { ok: true }>(
  stage: ClinicSheetReadStage,
  run: () => Promise<T | ReadFailure>,
  sleepImpl: SleepFn
): Promise<T | ReadFailure> {
  let last: ReadFailure = fail(stage, 0, "no attempt");
  for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt += 1) {
    try {
      const result = await run();
      if (result.ok) return result;
      last = result;
      if (result.status !== 0 && !isTransientHttpStatus(result.status)) return last;
    } catch (err) {
      last = fail(stage, 0, errorDetail(err));
    }
    if (attempt < READ_ATTEMPTS) await sleepImpl(retryDelayMs(attempt));
  }
  return last;
}

async function fetchSheet(params: {
  fetchImpl: FetchImpl;
  url: string;
  token: string;
  stage: "metadata" | "values";
  sleepImpl: SleepFn;
}): Promise<{ ok: true; response: Response } | ReadFailure> {
  return retryTransient(
    params.stage,
    async () => {
      const response = await params.fetchImpl(params.url, {
        headers: { Authorization: `Bearer ${params.token}` }
      });
      if (response.ok) return { ok: true, response };
      const detail = (await response.text()).slice(0, 300);
      return fail(params.stage, response.status, detail);
    },
    params.sleepImpl
  );
}

async function readJson(
  response: Response,
  stage: "metadata" | "values"
): Promise<{ ok: true; body: unknown } | ReadFailure> {
  try {
    return { ok: true, body: await response.json() };
  } catch (err) {
    return fail(stage, response.status, errorDetail(err));
  }
}

/**
 * Read one tab by gid. A renamed tab still matches, because the gid does not
 * change when the title does. A missing gid, or a 403 after the robot is
 * removed from the share, comes back as a failed read and is not retried.
 * A 429 or 5xx is retried: Sheets returns HTTP 500 for a single values.get
 * often enough that one attempt was dropping a whole minute of clinic intake.
 */
export async function readClinicSheetTab(params: {
  key: GcpServiceAccountKey;
  spreadsheetId: string;
  sheetGid: number;
  fetchImpl?: FetchImpl;
  nowMs?: number;
  sleepImpl?: SleepFn;
}): Promise<SheetReadResult> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const sleepImpl = params.sleepImpl ?? sleep;
  const tokenResult = await retryTransient(
    "token",
    async () => {
      try {
        const token = await fetchGoogleAccessToken({
          key: params.key,
          scope: CLINIC_SHEETS_SCOPE,
          fetchImpl,
          nowMs: params.nowMs
        });
        return { ok: true as const, token };
      } catch (err) {
        const detail = errorDetail(err);
        return fail("token", httpStatus(detail), detail);
      }
    },
    sleepImpl
  );
  if (!tokenResult.ok) return tokenResult;

  const metaUrl =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(params.spreadsheetId)}` +
    "?fields=sheets.properties(sheetId,title,gridProperties.rowCount)";
  const metaFetched = await fetchSheet({
    fetchImpl,
    url: metaUrl,
    token: tokenResult.token,
    stage: "metadata",
    sleepImpl
  });
  if (!metaFetched.ok) return metaFetched;
  const metaParsed = await readJson(metaFetched.response, "metadata");
  if (!metaParsed.ok) return metaParsed;
  const meta = asObject(metaParsed.body) as SpreadsheetMeta;
  const sheet = meta.sheets?.find((item) => item.properties?.sheetId === params.sheetGid)?.properties;
  if (!sheet?.title) {
    return fail("gid", 404, "sheet gid not found");
  }
  const title = sheet.title;

  const { limit, gridExceedsCap } = clinicSheetRowLimit(sheet.gridProperties?.rowCount);
  const values: string[][] = [];
  let truncated = false;
  for (let startRow = 1; startRow <= limit; startRow += CLINIC_SHEET_PAGE_ROWS) {
    const endRow = Math.min(startRow + CLINIC_SHEET_PAGE_ROWS - 1, limit);
    const range = encodeURIComponent(clinicSheetA1Range(title, startRow, endRow));
    const valuesUrl =
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(params.spreadsheetId)}` +
      `/values/${range}`;
    const valuesFetched = await fetchSheet({
      fetchImpl,
      url: valuesUrl,
      token: tokenResult.token,
      stage: "values",
      sleepImpl
    });
    if (!valuesFetched.ok) return valuesFetched;
    const valuesParsed = await readJson(valuesFetched.response, "values");
    if (!valuesParsed.ok) return valuesParsed;
    const pageBody = asObject(valuesParsed.body) as { values?: unknown };
    const rawRows = pageBody.values;
    const page = (Array.isArray(rawRows) ? rawRows : []).map((row) =>
      Array.isArray(row) ? row.map(cellText) : []
    );
    values.push(...page);
    const pageHeight = endRow - startRow + 1;
    if (page.length < pageHeight) break;
    if (endRow >= limit) truncated = gridExceedsCap;
  }
  return { ok: true, grid: { title, values }, truncated };
}

export function clinicSheetsKeyFromEnv(raw: string | null | undefined): GcpServiceAccountKey | null {
  return parseGcpServiceAccountKey(raw);
}
