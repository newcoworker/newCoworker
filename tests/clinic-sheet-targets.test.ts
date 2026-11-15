/**
 * Pins loadClinicSheetTargets: the poller and the push webhook read the
 * clinic_sheet_targets table, and each target carries the location id
 * and timezone of its business_locations row. A read error, a malformed
 * row, or zero rows fails closed, never a silent empty poll.
 */
import { describe, expect, it } from "vitest";
import {
  CLINIC_SHEETS_BUSINESS_ID,
  loadClinicSheetTargets
} from "@/lib/clinic-sheets/config";

type QueryCapture = {
  columns: string;
  eqColumn: string;
  eqValue: string;
  orderColumn: string;
};

function targetRow(overrides: Record<string, unknown> = {}) {
  return {
    spreadsheet_id: "sheet-1",
    sheet_gid: 7,
    clinic_name: "Eros Vitality",
    require_10_day: false,
    location_id: "loc-eros",
    business_locations: { timezone: "America/New_York" },
    ...overrides
  };
}

function makeDb(
  rows: unknown[] | null,
  error: { message: string } | null = null,
  capture?: QueryCapture
) {
  return {
    from(table: string) {
      expect(table).toBe("clinic_sheet_targets");
      return {
        select(columns: string) {
          return {
            eq(column: string, value: string) {
              return {
                order(orderColumn: string) {
                  if (capture) {
                    capture.columns = columns;
                    capture.eqColumn = column;
                    capture.eqValue = value;
                    capture.orderColumn = orderColumn;
                  }
                  return Promise.resolve({ data: rows, error });
                }
              };
            }
          };
        }
      };
    }
  };
}

describe("loadClinicSheetTargets", () => {
  it("maps rows to targets with the location id and timezone", async () => {
    const capture = {} as QueryCapture;
    const rows = [
      targetRow(),
      targetRow({
        spreadsheet_id: "sheet-2",
        sheet_gid: 9,
        clinic_name: "Dane Functional Health",
        require_10_day: true,
        location_id: "loc-dane",
        business_locations: { timezone: "America/Los_Angeles" }
      })
    ];
    const result = await loadClinicSheetTargets(makeDb(rows, null, capture) as never);
    expect(result).toEqual({
      ok: true,
      targets: [
        {
          spreadsheetId: "sheet-1",
          sheetGid: 7,
          clinicName: "Eros Vitality",
          require10Day: false,
          locationId: "loc-eros",
          timezone: "America/New_York"
        },
        {
          spreadsheetId: "sheet-2",
          sheetGid: 9,
          clinicName: "Dane Functional Health",
          require10Day: true,
          locationId: "loc-dane",
          timezone: "America/Los_Angeles"
        }
      ]
    });
    expect(capture.eqColumn).toBe("business_id");
    expect(capture.eqValue).toBe(CLINIC_SHEETS_BUSINESS_ID);
    expect(capture.orderColumn).toBe("clinic_name");
    expect(capture.columns).toContain("business_locations");
    expect(capture.columns).toContain("timezone");
  });

  it("keeps a null location timezone as a fall-through, not an error", async () => {
    const result = await loadClinicSheetTargets(
      makeDb([targetRow({ business_locations: { timezone: null } })]) as never
    );
    expect(result).toEqual({
      ok: true,
      targets: [
        expect.objectContaining({ clinicName: "Eros Vitality", timezone: null })
      ]
    });
  });

  it("keeps a missing location row as a fall-through, not an error", async () => {
    const nullLocation = await loadClinicSheetTargets(
      makeDb([targetRow({ business_locations: null })]) as never
    );
    expect(nullLocation).toEqual({
      ok: true,
      targets: [expect.objectContaining({ timezone: null })]
    });
    const absentLocation = await loadClinicSheetTargets(
      makeDb([targetRow({ business_locations: undefined })]) as never
    );
    expect(absentLocation).toEqual({
      ok: true,
      targets: [expect.objectContaining({ timezone: null })]
    });
  });

  it("accepts a numeric string gid, the shape PostgREST can return for a bigint", async () => {
    const result = await loadClinicSheetTargets(
      makeDb([targetRow({ sheet_gid: "660314714" })]) as never
    );
    expect(result).toEqual({
      ok: true,
      targets: [expect.objectContaining({ sheetGid: 660314714 })]
    });
  });

  it("fails closed on a read error, a throw, a malformed row, and zero rows", async () => {
    const readError = await loadClinicSheetTargets(
      makeDb(null, { message: "table down" }) as never
    );
    expect(readError).toEqual({ ok: false, error: "table down" });

    const throwing = {
      from() {
        throw new Error("client down");
      }
    };
    expect(await loadClinicSheetTargets(throwing as never)).toEqual({
      ok: false,
      error: "client down"
    });

    const throwingString = {
      from() {
        throw "client down as a string";
      }
    };
    expect(await loadClinicSheetTargets(throwingString as never)).toEqual({
      ok: false,
      error: "client down as a string"
    });

    const malformed = await loadClinicSheetTargets(
      makeDb([targetRow({ location_id: "  " })]) as never
    );
    expect(malformed.ok).toBe(false);

    const nonIntegerGid = await loadClinicSheetTargets(
      makeDb([targetRow({ sheet_gid: 7.5 })]) as never
    );
    expect(nonIntegerGid.ok).toBe(false);

    const badZone = await loadClinicSheetTargets(
      makeDb([targetRow({ business_locations: { timezone: 42 } })]) as never
    );
    expect(badZone.ok).toBe(false);

    const empty = await loadClinicSheetTargets(makeDb([]) as never);
    expect(empty).toEqual({ ok: false, error: "No clinic sheet targets are configured" });

    const noRows = await loadClinicSheetTargets(makeDb(null) as never);
    expect(noRows.ok).toBe(false);
  });

  it("rejects every other malformed row shape", async () => {
    // One bad row fails the whole load: a half-loaded target list would
    // silently drop a clinic. Each variant below hits a distinct guard
    // in parseTargetRow, and the 100% coverage threshold pins them all.
    const badRows: Array<Record<string, unknown> | unknown[]> = [
      targetRow({ spreadsheet_id: 42 }),
      targetRow({ spreadsheet_id: "  " }),
      targetRow({ clinic_name: "" }),
      targetRow({ location_id: 7 }),
      targetRow({ sheet_gid: "not-a-number" }),
      targetRow({ sheet_gid: null }),
      targetRow({ require_10_day: "yes" }),
      targetRow({ require_10_day: undefined }),
      targetRow({ business_locations: [] }),
      targetRow({ business_locations: "America/New_York" }),
      targetRow({ business_locations: { timezone: "" } }),
      targetRow({ business_locations: { timezone: "  " } }),
      ["not", "a", "row"],
      "not-a-row"
    ];
    for (const bad of badRows) {
      const result = await loadClinicSheetTargets(makeDb([bad]) as never);
      expect(result.ok, JSON.stringify(bad)).toBe(false);
    }
    const nonObject = await loadClinicSheetTargets(makeDb([null]) as never);
    expect(nonObject.ok).toBe(false);
  });
});
