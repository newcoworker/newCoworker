import { describe, expect, it } from "vitest";
import {
  CLINIC_SHEET_PAGE_ROWS,
  clinicSheetA1Range,
  clinicSheetColumnLetters,
  clinicSheetMarkColumn,
  clinicSheetMarkValue,
  clinicSheetRowLimit,
  parseClinicSheetRows
} from "@/lib/clinic-sheets/rows";

const HEADERS = ["First Name", "Last Name", "Phone", "D", "E", "F", "Program"];

describe("parseClinicSheetRows", () => {
  it("keeps a row with a first name, a last name, and a phone", () => {
    const parsed = parseClinicSheetRows(
      [HEADERS, ["Ada", "Lovelace", "(480) 555-0100", "", "", "", ""]],
      { require10Day: false }
    );
    expect(parsed).toEqual({
      ok: true,
      patients: [
        {
          firstName: "Ada",
          lastName: "Lovelace",
          phoneE164: "+14805550100",
          fullName: "Ada Lovelace",
          email: "",
          sheetRow: 2
        }
      ]
    });
  });

  it("uses the Email column and ignores Emailed and a blank or invalid address", () => {
    const parsed = parseClinicSheetRows(
      [
        ["First Name", "Last Name", "Phone", "Emailed", "Email", "Send Welcome Email"],
        ["Ada", "Lovelace", "4805550100", "yes", "ada@example.com", "yes"],
        ["Grace", "Hopper", "4805550101", "yes", "", "yes"],
        ["Mary", "Jackson", "4805550102", "yes", "not-an-email", "yes"],
        ["Ida", "Wells", "4805550103"]
      ],
      { require10Day: false }
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.patients.map((patient) => patient.email)).toEqual([
      "ada@example.com",
      "",
      "",
      ""
    ]);
  });

  it("accepts First, Last, and Mobile headers", () => {
    const parsed = parseClinicSheetRows(
      [
        ["First", "Last", "Mobile"],
        ["Grace", "Hopper", "+1 480 555 0199"]
      ],
      { require10Day: false }
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.patients[0]?.phoneE164).toBe("+14805550199");
  });

  it("skips a row that is missing a name or a dialable phone", () => {
    const parsed = parseClinicSheetRows(
      [
        HEADERS,
        ["", "Lovelace", "4805550101"],
        ["Ada", "", "4805550102"],
        ["Ada", "Lovelace", ""],
        ["Ada", "Lovelace", "123"],
        ["Ada", "Lovelace", "4805550100"]
      ],
      { require10Day: false }
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.patients).toHaveLength(1);
  });

  it("sends the same phone on one sheet once inside a single read", () => {
    const parsed = parseClinicSheetRows(
      [
        HEADERS,
        ["Ada", "Lovelace", "4805550100"],
        ["Ada", "Lovelace", "(480) 555-0100"]
      ],
      { require10Day: false }
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.patients).toHaveLength(1);
  });

  it("on Dane keeps only column G exactly 10-Day", () => {
    const parsed = parseClinicSheetRows(
      [
        HEADERS,
        ["Ada", "One", "4805550101", "", "", "", "10-Day"],
        ["Grace", "Two", "4805550102", "", "", "", "10-day"],
        ["Mary", "Three", "4805550103", "", "", "", " 10-Day "],
        ["Ida", "Four", "4805550104", "", "", "", "Other"],
        ["No", "ColumnG", "4805550105"]
      ],
      { require10Day: true }
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.patients.map((patient) => patient.firstName)).toEqual(["Ada", "Mary"]);
  });

  it("fails when a name or phone header was renamed", () => {
    expect(
      parseClinicSheetRows([["Given", "Family", "Tel"], ["Ada", "Lovelace", "4805550100"]], {
        require10Day: false
      })
    ).toEqual({ ok: false, reason: "missing_name_or_phone_column" });
  });

  it("skips a short row and a short code", () => {
    const parsed = parseClinicSheetRows(
      [
        HEADERS,
        [],
        ["Ada"],
        ["Ada", "Lovelace"],
        ["Ada", "Lovelace", "12345"]
      ],
      { require10Day: false }
    );
    expect(parsed).toEqual({ ok: true, patients: [] });
  });

  it("fails on an empty grid", () => {
    expect(parseClinicSheetRows([], { require10Day: false })).toEqual({
      ok: false,
      reason: "missing_name_or_phone_column"
    });
  });
});

describe("clinicSheetA1Range", () => {
  it("quotes a tab title and bounds the window", () => {
    expect(clinicSheetA1Range("O'Brien", 1, 1000)).toBe("'O''Brien'!A1:Z1000");
  });
});

describe("clinicSheetRowLimit", () => {
  it("uses one page when the grid size is missing or unusable", () => {
    expect(clinicSheetRowLimit(undefined)).toEqual({
      limit: CLINIC_SHEET_PAGE_ROWS,
      gridExceedsCap: false
    });
    expect(clinicSheetRowLimit(0)).toEqual({
      limit: CLINIC_SHEET_PAGE_ROWS,
      gridExceedsCap: false
    });
    expect(clinicSheetRowLimit(-5)).toEqual({
      limit: CLINIC_SHEET_PAGE_ROWS,
      gridExceedsCap: false
    });
    expect(clinicSheetRowLimit(1.5)).toEqual({
      limit: CLINIC_SHEET_PAGE_ROWS,
      gridExceedsCap: false
    });
    expect(clinicSheetRowLimit("1000")).toEqual({
      limit: CLINIC_SHEET_PAGE_ROWS,
      gridExceedsCap: false
    });
  });

  it("keeps a grid that fits and clips one that does not", () => {
    expect(clinicSheetRowLimit(86)).toEqual({ limit: 86, gridExceedsCap: false });
    const capped = clinicSheetRowLimit(1_000_000);
    expect(capped.gridExceedsCap).toBe(true);
    expect(capped.limit).toBeGreaterThan(CLINIC_SHEET_PAGE_ROWS);
    expect(clinicSheetRowLimit(capped.limit)).toEqual({
      limit: capped.limit,
      gridExceedsCap: false
    });
    expect(clinicSheetRowLimit(capped.limit + 1)).toEqual(capped);
  });
});

describe("clinic sheet check columns", () => {
  const dane = ["Signup Date", "First Name", "Last Name", "Phone", "Email", "Notes", "Program", "Sent Welcome Email", "Called", "Texted", "Last Texted"];
  const nj = ["Signup Date", "First Name", "Last Name", "Phone", "Email", "Notes", "Sent Welcome Email", "Called", "Texted"];

  it("finds the check columns by header, not by a fixed letter", () => {
    expect(clinicSheetMarkColumn(dane, "welcome_email")).toBe(7);
    expect(clinicSheetMarkColumn(nj, "welcome_email")).toBe(6);
    expect(clinicSheetMarkColumn(dane, "called")).toBe(8);
    expect(clinicSheetMarkColumn(dane, "texted")).toBe(9);
    expect(clinicSheetMarkColumn(["Email", "Last Texted", "Last Emailed"], "welcome_email")).toBe(-1);
    expect(clinicSheetMarkColumn(["Email", "Last Texted"], "texted")).toBe(-1);
    expect(clinicSheetMarkColumn(["Send Welcome Email", "Call", "Text"], "welcome_email")).toBe(0);
    expect(clinicSheetMarkColumn(["Send Welcome Email", "Call", "Text"], "called")).toBe(1);
    expect(clinicSheetMarkColumn(["Send Welcome Email", "Call", "Text"], "texted")).toBe(2);
  });

  it("writes SENT for the welcome email and X for the call and the text", () => {
    expect(clinicSheetMarkValue("welcome_email")).toBe("SENT");
    expect(clinicSheetMarkValue("called")).toBe("X");
    expect(clinicSheetMarkValue("texted")).toBe("X");
    expect(clinicSheetColumnLetters(0)).toBe("A");
    expect(clinicSheetColumnLetters(7)).toBe("H");
    expect(clinicSheetColumnLetters(26)).toBe("AA");
  });

  it("keeps the sheet row when an earlier row is missing", () => {
    const values = [["First Name", "Last Name", "Phone"]];
    values[2] = ["Ada", "Lovelace", "4805550100"];
    const parsed = parseClinicSheetRows(values, { require10Day: false });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.patients[0]?.sheetRow).toBe(3);
  });
});
