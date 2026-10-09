import { normalizeContactNumber } from "@/lib/telnyx/format";

export type ClinicSheetPatient = {
  firstName: string;
  lastName: string;
  /** E.164, the identity used so a later edit of the same phone is not sent again. */
  phoneE164: string;
  fullName: string;
  /** Empty when the sheet has no Email column or the cell is blank. */
  email: string;
  /** 1-based sheet row, header is row 1, so the first patient is row 2. */
  sheetRow: number;
};

export type ClinicSheetMark = "welcome_email" | "called" | "texted";

export type ParsedClinicSheet =
  | { ok: true; patients: ClinicSheetPatient[] }
  | { ok: false; reason: "missing_name_or_phone_column" };

const COLUMN_G = 6;

/**
 * Rows in one values.get. An open-ended `A:Z` makes Sheets materialize the
 * whole column and is a known source of intermittent HTTP 500s, including
 * on sheets that are only a few dozen rows. The reader pages these windows
 * from row 1 and stops when a window comes back short.
 */
export const CLINIC_SHEET_PAGE_ROWS = 1000;

/**
 * Hard stop so a grid someone dragged to the bottom cannot turn one poll
 * into dozens of reads. A full page at this cap is reported as truncated.
 */
export const CLINIC_SHEET_MAX_ROWS = 10_000;

function headerKey(cell: string): string {
  return cell.trim().toLowerCase().replace(/[^a-z]/g, "");
}

function findColumn(headers: string[], accept: (key: string) => boolean): number {
  return headers.findIndex((cell) => accept(headerKey(cell)));
}

function welcomeHeader(key: string): boolean {
  return key === "sentwelcomeemail" || key === "sendwelcomeemail";
}

/** Column for a completion mark. Email (the address) and Last Texted do not match. */
export function clinicSheetMarkColumn(headers: string[], mark: ClinicSheetMark): number {
  if (mark === "welcome_email") return findColumn(headers, welcomeHeader);
  if (mark === "called") return findColumn(headers, (key) => key === "called" || key === "call");
  return findColumn(headers, (key) => key === "texted" || key === "text");
}

/** What Brett already types in those columns: SENT for the welcome email, X for the call and the text. */
export function clinicSheetMarkValue(mark: ClinicSheetMark): string {
  return mark === "welcome_email" ? "SENT" : "X";
}

/** 0 -> A, 7 -> H, 26 -> AA. */
export function clinicSheetColumnLetters(index: number): string {
  let n = index + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

/**
 * A row is a new patient when it has a first name, a last name, and a phone
 * number. Dane also requires column G to be exactly "10-Day". Incomplete
 * rows are skipped, not an error: a later edit that fills them in can still
 * send. A renamed name or phone header is an error so the caller does not
 * treat the sheet as baselined.
 */
export function parseClinicSheetRows(
  values: string[][],
  options: { require10Day: boolean }
): ParsedClinicSheet {
  const headers = values[0] ?? [];
  const firstCol = findColumn(headers, (key) => key === "firstname" || key === "first");
  const lastCol = findColumn(headers, (key) => key === "lastname" || key === "last");
  const phoneCol = findColumn(
    headers,
    (key) => key.includes("phone") || key === "mobile" || key === "cell"
  );
  const emailCol = findColumn(headers, (key) => key === "email");
  if (firstCol < 0 || lastCol < 0 || phoneCol < 0) {
    return { ok: false, reason: "missing_name_or_phone_column" };
  }

  const patients: ClinicSheetPatient[] = [];
  const seen = new Set<string>();
  for (let i = 1; i < values.length; i += 1) {
    const row = values[i] ?? [];
    if (options.require10Day && (row[COLUMN_G] ?? "").trim() !== "10-Day") continue;
    const firstName = (row[firstCol] ?? "").trim();
    const lastName = (row[lastCol] ?? "").trim();
    if (!firstName || !lastName) continue;
    const normalized = normalizeContactNumber(row[phoneCol] ?? "");
    if (!normalized.ok || !normalized.value.startsWith("+")) continue;
    if (seen.has(normalized.value)) continue;
    seen.add(normalized.value);
    const email = emailCol < 0 ? "" : (row[emailCol] ?? "").trim();
    patients.push({
      firstName,
      lastName,
      phoneE164: normalized.value,
      fullName: `${firstName} ${lastName}`,
      email: email.includes("@") ? email : "",
      sheetRow: i + 1
    });
  }
  return { ok: true, patients };
}

/**
 * How far to page. A missing or unusable grid size uses one page. A grid
 * taller than the cap is clipped, and the caller is told so the rows past
 * the cap are not mistaken for "not on the sheet".
 */
export function clinicSheetRowLimit(rowCount: unknown): { limit: number; gridExceedsCap: boolean } {
  if (typeof rowCount !== "number" || !Number.isInteger(rowCount) || rowCount < 1) {
    return { limit: CLINIC_SHEET_PAGE_ROWS, gridExceedsCap: false };
  }
  if (rowCount > CLINIC_SHEET_MAX_ROWS) {
    return { limit: CLINIC_SHEET_MAX_ROWS, gridExceedsCap: true };
  }
  return { limit: rowCount, gridExceedsCap: false };
}

/** A1 window for a tab title. The title can change; the caller resolved it from the gid. */
export function clinicSheetA1Range(title: string, startRow: number, endRow: number): string {
  return `'${title.replace(/'/g, "''")}'!A${startRow}:Z${endRow}`;
}
