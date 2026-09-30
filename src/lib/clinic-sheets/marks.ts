import { fetchGoogleAccessToken, type GcpServiceAccountKey } from "@/lib/google/bigquery";
import { CLINIC_SHEETS_SCOPE } from "@/lib/clinic-sheets/read";
import {
  clinicSheetA1Range,
  clinicSheetColumnLetters,
  clinicSheetMarkColumn,
  clinicSheetMarkValue,
  type ClinicSheetMark
} from "@/lib/clinic-sheets/rows";

type FetchImpl = typeof fetch;

export type ClinicSheetMarkResult =
  | { ok: true; wrote: boolean; reason?: "missing_column" | "already_marked" }
  | { ok: false; reason: string };

function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null) return {};
  return body as Record<string, unknown>;
}

function cellText(value: unknown): string {
  if (value == null) return "";
  return String(value);
}

async function sheetsGet(
  fetchImpl: FetchImpl,
  url: string,
  token: string
): Promise<{ ok: true; body: unknown } | { ok: false; reason: string }> {
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 200);
    return { ok: false, reason: `HTTP ${res.status} ${detail}` };
  }
  return { ok: true, body: await res.json() };
}

/**
 * Write SENT or X into the checkmark column on one patient row.
 * A cell that already has a value is left alone. A sheet without that
 * header is skipped, not a failure of the call or the text.
 */
export async function markClinicSheetCell(params: {
  key: GcpServiceAccountKey;
  spreadsheetId: string;
  sheetGid: number;
  sheetRow: number;
  mark: ClinicSheetMark;
  fetchImpl?: FetchImpl;
  nowMs?: number;
}): Promise<ClinicSheetMarkResult> {
  const fetchImpl = params.fetchImpl ?? fetch;
  let token: string;
  try {
    token = await fetchGoogleAccessToken({
      key: params.key,
      scope: CLINIC_SHEETS_SCOPE,
      fetchImpl,
      nowMs: params.nowMs
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: message };
  }

  const metaUrl =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(params.spreadsheetId)}` +
    "?fields=sheets.properties(sheetId,title)";
  const meta = await sheetsGet(fetchImpl, metaUrl, token);
  if (!meta.ok) return meta;
  const sheets = asObject(meta.body).sheets;
  const list = Array.isArray(sheets) ? sheets : [];
  let title = "";
  for (const item of list) {
    const properties = asObject(asObject(item).properties);
    if (properties.sheetId === params.sheetGid && typeof properties.title === "string") {
      title = properties.title;
    }
  }
  if (!title) return { ok: false, reason: "sheet gid not found" };

  const headerRange = encodeURIComponent(clinicSheetA1Range(title, 1, 1));
  const headerUrl =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(params.spreadsheetId)}` +
    `/values/${headerRange}`;
  const headerRes = await sheetsGet(fetchImpl, headerUrl, token);
  if (!headerRes.ok) return headerRes;
  const headerRows = asObject(headerRes.body).values;
  const headers = Array.isArray(headerRows) && Array.isArray(headerRows[0])
    ? headerRows[0].map(cellText)
    : [];
  const column = clinicSheetMarkColumn(headers, params.mark);
  if (column < 0) return { ok: true, wrote: false, reason: "missing_column" };

  const letters = clinicSheetColumnLetters(column);
  const cellRange = encodeURIComponent(
    `'${title.replace(/'/g, "''")}'!${letters}${params.sheetRow}`
  );
  const cellUrl =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(params.spreadsheetId)}` +
    `/values/${cellRange}`;
  const current = await sheetsGet(fetchImpl, cellUrl, token);
  if (!current.ok) return current;
  const currentRows = asObject(current.body).values;
  const existing =
    Array.isArray(currentRows) && Array.isArray(currentRows[0]) ? cellText(currentRows[0][0]) : "";
  if (existing.trim()) return { ok: true, wrote: false, reason: "already_marked" };

  const value = clinicSheetMarkValue(params.mark);
  const updated = await fetchImpl(`${cellUrl}?valueInputOption=RAW`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ values: [[value]] })
  });
  if (!updated.ok) {
    const detail = (await updated.text()).slice(0, 200);
    return { ok: false, reason: `HTTP ${updated.status} ${detail}` };
  }
  return { ok: true, wrote: true };
}
