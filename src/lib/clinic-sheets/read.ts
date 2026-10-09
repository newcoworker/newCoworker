import {
  fetchGoogleAccessToken,
  parseGcpServiceAccountKey,
  type GcpServiceAccountKey
} from "@/lib/google/bigquery";
import {
  CLINIC_SHEET_MAX_ROWS,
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
  return status === 408 || status >= 500;
}

/** How long a minted clinic-sheet token is reused. Google's token lasts an hour. */
const TOKEN_FRESH_MS = 50 * 60 * 1000;

export type ClinicSheetTokenCache = {
  current: { email: string; token: string; freshUntilMs: number } | null;
};

/**
 * One Sheets access token for the poll. A cache hit skips the token
 * endpoint until the token is near expiry. A 429 is returned immediately.
 * A 5xx is retried.
 */
export async function clinicSheetsAccessToken(params: {
  key: GcpServiceAccountKey;
  fetchImpl?: FetchImpl;
  nowMs?: number;
  sleepImpl?: SleepFn;
  cache?: ClinicSheetTokenCache;
}): Promise<{ ok: true; token: string } | ReadFailure> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const sleepImpl = params.sleepImpl ?? sleep;
  const now = params.nowMs ?? Date.now();
  const cached = params.cache?.current;
  if (cached && cached.email === params.key.client_email && cached.freshUntilMs > now) {
    return { ok: true, token: cached.token };
  }
  const minted = await retryTransient(
    "token",
    async () => {
      try {
        const token = await fetchGoogleAccessToken({
          key: params.key,
          scope: CLINIC_SHEETS_SCOPE,
          fetchImpl,
          nowMs: now
        });
        return { ok: true as const, token };
      } catch (err) {
        const detail = errorDetail(err);
        return fail("token", httpStatus(detail), detail);
      }
    },
    sleepImpl
  );
  if (minted.ok && params.cache) {
    params.cache.current = {
      email: params.key.client_email,
      token: minted.token,
      freshUntilMs: now + TOKEN_FRESH_MS
    };
  }
  return minted;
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
 * Retry a Sheets call. HTTP 408 and 5xx, plus a throw with no status
 * (a dropped connection), are tried again. A 401, 403, 404, or 429 returns
 * on the first attempt. A 429 is the per-minute read quota: another try in
 * the same second spends more of that quota. The poll stores a not-before
 * time and skips until it has passed.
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

async function readSheetMetadata(params: {
  fetchImpl: FetchImpl;
  sleepImpl: SleepFn;
  token: string;
  spreadsheetId: string;
  sheetGid: number;
}): Promise<{ ok: true; title: string; rowCount: unknown } | ReadFailure> {
  const metaUrl =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(params.spreadsheetId)}` +
    "?fields=sheets.properties(sheetId,title,gridProperties.rowCount)";
  const metaFetched = await fetchSheet({
    fetchImpl: params.fetchImpl,
    url: metaUrl,
    token: params.token,
    stage: "metadata",
    sleepImpl: params.sleepImpl
  });
  if (!metaFetched.ok) return metaFetched;
  const metaParsed = await readJson(metaFetched.response, "metadata");
  if (!metaParsed.ok) return metaParsed;
  const meta = asObject(metaParsed.body) as SpreadsheetMeta;
  const sheet = meta.sheets?.find((item) => item.properties?.sheetId === params.sheetGid)?.properties;
  if (!sheet?.title) {
    return fail("gid", 404, "sheet gid not found");
  }
  return { ok: true, title: sheet.title, rowCount: sheet.gridProperties?.rowCount };
}

async function readTabValues(params: {
  fetchImpl: FetchImpl;
  sleepImpl: SleepFn;
  token: string;
  spreadsheetId: string;
  title: string;
  rowCount: unknown;
}): Promise<{ ok: true; values: string[][]; truncated: boolean } | ReadFailure> {
  const { limit, gridExceedsCap } = clinicSheetRowLimit(params.rowCount);
  const values: string[][] = [];
  let truncated = false;
  for (let startRow = 1; startRow <= limit; startRow += CLINIC_SHEET_PAGE_ROWS) {
    const endRow = Math.min(startRow + CLINIC_SHEET_PAGE_ROWS - 1, limit);
    const range = encodeURIComponent(clinicSheetA1Range(params.title, startRow, endRow));
    const valuesUrl =
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(params.spreadsheetId)}` +
      `/values/${range}`;
    const valuesFetched = await fetchSheet({
      fetchImpl: params.fetchImpl,
      url: valuesUrl,
      token: params.token,
      stage: "values",
      sleepImpl: params.sleepImpl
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
  return { ok: true, values, truncated };
}

/**
 * Read one tab by gid. A renamed tab still matches, because the gid does not
 * change when the title does. Pass `knownTitle` to skip the tab list and
 * read the data range directly. A 400 on that range (the title changed)
 * lists tabs once and reads again. A missing gid, or a 403 after the robot
 * is removed from the share, comes back as a failed read and is not retried.
 * A 5xx is retried: Sheets returns HTTP 500 for a single values.get often
 * enough that one attempt was dropping a whole minute of clinic intake.
 * A 429 is not retried.
 */
export async function readClinicSheetTab(params: {
  key: GcpServiceAccountKey;
  spreadsheetId: string;
  sheetGid: number;
  fetchImpl?: FetchImpl;
  nowMs?: number;
  sleepImpl?: SleepFn;
  /** Reuse the poll's token. When omitted, a token is minted for this read. */
  token?: string;
  /** Tab title learned on an earlier poll. Skips the spreadsheet metadata read. */
  knownTitle?: string;
}): Promise<SheetReadResult> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const sleepImpl = params.sleepImpl ?? sleep;
  const tokenResult = params.token
    ? { ok: true as const, token: params.token }
    : await clinicSheetsAccessToken({
        key: params.key,
        fetchImpl,
        nowMs: params.nowMs,
        sleepImpl
      });
  if (!tokenResult.ok) return tokenResult;

  const known = params.knownTitle?.trim() ?? "";
  if (known) {
    const direct = await readTabValues({
      fetchImpl,
      sleepImpl,
      token: tokenResult.token,
      spreadsheetId: params.spreadsheetId,
      title: known,
      // Page until a short window or the cap. A stored row count would miss
      // rows appended after the title was learned.
      rowCount: CLINIC_SHEET_MAX_ROWS + 1
    });
    if (direct.ok) {
      return { ok: true, grid: { title: known, values: direct.values }, truncated: direct.truncated };
    }
    // 400 is how Sheets rejects a range whose tab title no longer exists.
    if (direct.status !== 400) return direct;
  }

  const meta = await readSheetMetadata({
    fetchImpl,
    sleepImpl,
    token: tokenResult.token,
    spreadsheetId: params.spreadsheetId,
    sheetGid: params.sheetGid
  });
  if (!meta.ok) return meta;
  const values = await readTabValues({
    fetchImpl,
    sleepImpl,
    token: tokenResult.token,
    spreadsheetId: params.spreadsheetId,
    title: meta.title,
    rowCount: meta.rowCount
  });
  if (!values.ok) return values;
  return { ok: true, grid: { title: meta.title, values: values.values }, truncated: values.truncated };
}

export function clinicSheetsKeyFromEnv(raw: string | null | undefined): GcpServiceAccountKey | null {
  return parseGcpServiceAccountKey(raw);
}
